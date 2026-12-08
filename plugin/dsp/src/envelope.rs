//! DAHDSR envelope with an adjustable curve (src/dsp/envelope.ts).

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    Idle,
    Delay,
    Attack,
    Hold,
    Decay,
    Sustain,
    Release,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct EnvParams {
    pub delay: f64,
    pub attack: f64,
    pub hold: f64,
    pub decay: f64,
    pub sustain: f64,
    pub release: f64,
    /// 0 = linear segments, 1 = strongly exponential.
    pub curve: f64,
}

/// Convex 0..1 → 0..1 curve; k = 0 is a straight line.
#[inline]
pub fn shape(x: f64, k: f64) -> f64 {
    if k < 1e-3 {
        return x;
    }
    ((k * x).exp() - 1.0) / (k.exp() - 1.0)
}

#[derive(Clone, Debug)]
pub struct Envelope {
    pub stage: Stage,
    pub value: f64,
    t: f64,
    from: f64,
}

impl Default for Envelope {
    fn default() -> Self {
        Self { stage: Stage::Idle, value: 0.0, t: 0.0, from: 0.0 }
    }
}

impl Envelope {
    pub fn trigger(&mut self) {
        self.from = self.value;
        self.t = 0.0;
        self.stage = Stage::Delay;
    }

    pub fn release(&mut self) {
        if self.stage == Stage::Idle || self.stage == Stage::Release {
            return;
        }
        self.from = self.value;
        self.t = 0.0;
        self.stage = Stage::Release;
    }

    pub fn reset(&mut self) {
        self.stage = Stage::Idle;
        self.value = 0.0;
        self.t = 0.0;
        self.from = 0.0;
    }

    pub fn active(&self) -> bool {
        self.stage != Stage::Idle
    }

    /// Advances by dt seconds and returns the new level. speed > 1 shortens every stage.
    pub fn advance(&mut self, dt: f64, p: &EnvParams, speed: f64) -> f64 {
        let k = p.curve * 7.0;
        let mut left = dt * speed;
        for _ in 0..8 {
            match self.stage {
                Stage::Idle => {
                    self.value = 0.0;
                    return 0.0;
                }
                Stage::Sustain => {
                    self.value = p.sustain;
                    return self.value;
                }
                Stage::Delay | Stage::Hold => {
                    let len = if self.stage == Stage::Delay { p.delay } else { p.hold };
                    if self.t + left < len {
                        self.t += left;
                        return self.value;
                    }
                    left -= (len - self.t).max(0.0);
                    self.t = 0.0;
                    if self.stage == Stage::Delay {
                        self.stage = Stage::Attack;
                    } else {
                        self.stage = Stage::Decay;
                        self.from = self.value;
                    }
                }
                Stage::Attack => {
                    let len = p.attack;
                    if self.t + left < len {
                        self.t += left;
                        let x = self.t / len;
                        self.value = self.from + (1.0 - self.from) * (1.0 - shape(1.0 - x, k * 0.6));
                        return self.value;
                    }
                    left -= (len - self.t).max(0.0);
                    self.value = 1.0;
                    self.t = 0.0;
                    self.stage = Stage::Hold;
                }
                Stage::Decay => {
                    let len = p.decay;
                    if self.t + left < len {
                        self.t += left;
                        let x = self.t / len;
                        self.value = p.sustain + (self.from - p.sustain) * shape(1.0 - x, k);
                        return self.value;
                    }
                    left -= (len - self.t).max(0.0);
                    self.t = 0.0;
                    self.stage = Stage::Sustain;
                }
                Stage::Release => {
                    let len = p.release;
                    if self.t + left < len {
                        self.t += left;
                        let x = self.t / len;
                        self.value = self.from * shape(1.0 - x, k);
                        return self.value;
                    }
                    self.reset();
                    return 0.0;
                }
            }
        }
        self.value
    }
}
