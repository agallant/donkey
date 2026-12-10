//! `DynamicsCompressorNode`, following the algorithm in the Web Audio specification as browsers
//! implement it: a 6 ms look-ahead, a soft knee curve with matched slopes, an attack that slows
//! as it nears its target, an adaptive release curve, and automatic make-up gain. Arithmetic is in
//! 32-bit floats, as in the browsers.

use std::f32::consts::FRAC_PI_2;

const MAX_PRE_DELAY: usize = 1024;
const MASK: usize = MAX_PRE_DELAY - 1;
const PRE_DELAY: f32 = 0.006;
const DIVISION: usize = 32;
const RELEASE_ZONES: [f32; 4] = [0.09, 0.16, 0.42, 0.98];

fn db_to_lin(db: f32) -> f32 {
    10f32.powf(0.05 * db)
}
fn lin_to_db(x: f32) -> f32 {
    if x == 0.0 {
        -1000.0
    } else {
        20.0 * x.log10()
    }
}

pub struct Compressor {
    sr: f32,
    pre: [Vec<f32>; 2],
    read: usize,
    write: usize,
    last_pre_frames: usize,
    detector_average: f32,
    compressor_gain: f32,
    max_attack_diff_db: f32,
    // Static curve.
    db_threshold: f32,
    db_knee: f32,
    ratio: f32,
    linear_threshold: f32,
    slope: f32,
    knee_threshold: f32,
    knee_threshold_db: f32,
    y_knee_threshold_db: f32,
    k: f32,
    // Parameters (k-rate).
    pub threshold: f32,
    pub knee: f32,
    pub ratio_param: f32,
    pub attack: f32,
    pub release: f32,
}

impl Compressor {
    pub fn new(sr: f64) -> Self {
        let mut c = Compressor {
            sr: sr as f32,
            pre: [vec![0.0; MAX_PRE_DELAY], vec![0.0; MAX_PRE_DELAY]],
            read: 0,
            write: 0,
            last_pre_frames: usize::MAX,
            detector_average: 0.0,
            compressor_gain: 1.0,
            max_attack_diff_db: -1.0,
            db_threshold: f32::NAN,
            db_knee: f32::NAN,
            ratio: f32::NAN,
            linear_threshold: 0.0,
            slope: 1.0,
            knee_threshold: 0.0,
            knee_threshold_db: 0.0,
            y_knee_threshold_db: 0.0,
            k: 1.0,
            // The node's defaults.
            threshold: -24.0,
            knee: 30.0,
            ratio_param: 12.0,
            attack: 0.003,
            release: 0.25,
        };
        c.set_pre_delay();
        c
    }

    pub fn reset(&mut self) {
        self.detector_average = 0.0;
        self.compressor_gain = 1.0;
        self.max_attack_diff_db = -1.0;
        self.last_pre_frames = usize::MAX;
        self.set_pre_delay();
    }

    /// Frames of look-ahead: how far behind its input the output runs.
    pub fn latency(&self) -> usize {
        ((PRE_DELAY * self.sr) as usize).min(MAX_PRE_DELAY - 1)
    }

    fn set_pre_delay(&mut self) {
        let frames = self.latency();
        if frames != self.last_pre_frames {
            self.last_pre_frames = frames;
            for b in &mut self.pre {
                b.fill(0.0);
            }
            self.read = 0;
            self.write = frames;
        }
    }

    fn knee_curve(&self, x: f32, k: f32) -> f32 {
        if x < self.linear_threshold {
            return x;
        }
        self.linear_threshold + (1.0 - (-k * (x - self.linear_threshold)).exp()) / k
    }

    fn saturate(&self, x: f32, k: f32) -> f32 {
        if x < self.knee_threshold {
            self.knee_curve(x, k)
        } else {
            let x_db = lin_to_db(x);
            let y_db = self.y_knee_threshold_db + self.slope * (x_db - self.knee_threshold_db);
            db_to_lin(y_db)
        }
    }

    fn slope_at(&self, x: f32, k: f32) -> f32 {
        if x < self.linear_threshold {
            return 1.0;
        }
        let x2 = x * 1.001;
        let (x_db, x2_db) = (lin_to_db(x), lin_to_db(x2));
        let (y_db, y2_db) = (lin_to_db(self.knee_curve(x, k)), lin_to_db(self.knee_curve(x2, k)));
        (y2_db - y_db) / (x2_db - x_db)
    }

    fn k_at_slope(&self, desired: f32) -> f32 {
        let x = db_to_lin(self.db_threshold + self.db_knee);
        let (mut min_k, mut max_k, mut k) = (0.1f32, 10000f32, 5f32);
        for _ in 0..15 {
            if self.slope_at(x, k) < desired {
                max_k = k;
            } else {
                min_k = k;
            }
            k = (min_k * max_k).sqrt();
        }
        k
    }

    fn update_curve(&mut self, db_threshold: f32, db_knee: f32, ratio: f32) -> f32 {
        if db_threshold != self.db_threshold || db_knee != self.db_knee || ratio != self.ratio {
            self.db_threshold = db_threshold;
            self.linear_threshold = db_to_lin(db_threshold);
            self.db_knee = db_knee;
            self.ratio = ratio;
            self.slope = 1.0 / ratio;
            let k = self.k_at_slope(1.0 / ratio);
            self.knee_threshold_db = db_threshold + db_knee;
            self.knee_threshold = db_to_lin(self.knee_threshold_db);
            self.y_knee_threshold_db = lin_to_db(self.knee_curve(self.knee_threshold, k));
            self.k = k;
        }
        self.k
    }

    /// Compresses one render quantum (a multiple of 32 frames) of stereo audio in place.
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = l.len();
        let threshold = self.threshold.clamp(-100.0, 0.0);
        let knee = self.knee.clamp(0.0, 40.0);
        let ratio = self.ratio_param.clamp(1.0, 20.0);
        let k = self.update_curve(threshold, knee, ratio);
        let full_range_gain = self.saturate(1.0, k);
        let makeup = (1.0 / full_range_gain).powf(0.6);
        let master_gain = makeup;
        let attack = self.attack.clamp(0.0, 1.0).max(0.001);
        let attack_frames = attack * self.sr;
        let release_frames = self.sr * self.release.clamp(0.0, 1.0);
        let sat_release_frames = 0.0025 * self.sr;
        let [y1, y2, y3, y4] = RELEASE_ZONES.map(|z| release_frames * z);
        let ka = 0.9999999999999998 * y1 + 1.8432219684323923e-16 * y2 - 1.9373394351676423e-16 * y3 + 8.824516011816245e-18 * y4;
        let kb = -1.5788320352845888 * y1 + 2.3305837032074286 * y2 - 0.9141194204840429 * y3 + 0.1623677525612032 * y4;
        let kc = 0.5334142869106424 * y1 - 1.272736789213631 * y2 + 0.9258856042207512 * y3 - 0.18656310191776226 * y4;
        let kd = 0.08783463138207234 * y1 - 0.1694162967925622 * y2 + 0.08588057951595272 * y3 - 0.00429891410546283 * y4;
        let ke = -0.042416883008123074 * y1 + 0.1115693827987602 * y2 - 0.09764676325265872 * y3 + 0.028494263462021576 * y4;
        self.set_pre_delay();

        let mut frame = 0;
        for _ in 0..n / DIVISION {
            if !self.detector_average.is_finite() {
                self.detector_average = 1.0;
            }
            let desired = self.detector_average;
            let scaled_desired = desired.asin() / FRAC_PI_2;
            let releasing = scaled_desired > self.compressor_gain;
            let mut diff_db = lin_to_db(self.compressor_gain / scaled_desired);
            let envelope_rate;
            if releasing {
                self.max_attack_diff_db = -1.0;
                if !diff_db.is_finite() {
                    diff_db = -1.0;
                }
                let x = 0.25 * (diff_db.clamp(-12.0, 0.0) + 12.0);
                let (x2, x3, x4) = (x * x, x * x * x, x * x * x * x);
                let frames = ka + kb * x + kc * x2 + kd * x3 + ke * x4;
                envelope_rate = db_to_lin(5.0 / frames);
            } else {
                if !diff_db.is_finite() {
                    diff_db = 1.0;
                }
                if self.max_attack_diff_db == -1.0 || self.max_attack_diff_db < diff_db {
                    self.max_attack_diff_db = diff_db;
                }
                let eff = self.max_attack_diff_db.max(0.5);
                envelope_rate = 1.0 - (0.25 / eff).powf(1.0 / attack_frames);
            }

            let mut avg = self.detector_average;
            let mut gain = self.compressor_gain;
            for _ in 0..DIVISION {
                let (sl, sr) = (l[frame], r[frame]);
                self.pre[0][self.write] = sl;
                self.pre[1][self.write] = sr;
                let input = sl.abs().max(sr.abs());
                let shaped = self.saturate(input, k);
                let attenuation = if input <= 0.0001 { 1.0 } else { shaped / input };
                let atten_db = (-lin_to_db(attenuation)).max(2.0);
                let sat_release_rate = db_to_lin(atten_db / sat_release_frames) - 1.0;
                let rate = if attenuation > avg { sat_release_rate } else { 1.0 };
                avg += (attenuation - avg) * rate;
                avg = avg.min(1.0);
                if !avg.is_finite() {
                    avg = 1.0;
                }
                if envelope_rate < 1.0 {
                    gain += (scaled_desired - gain) * envelope_rate;
                } else {
                    gain = (gain * envelope_rate).min(1.0);
                }
                let warped = (FRAC_PI_2 * gain).sin();
                let total = master_gain * warped;
                l[frame] = self.pre[0][self.read] * total;
                r[frame] = self.pre[1][self.read] * total;
                frame += 1;
                self.read = (self.read + 1) & MASK;
                self.write = (self.write + 1) & MASK;
            }
            self.detector_average = avg;
            self.compressor_gain = gain;
        }
    }
}
