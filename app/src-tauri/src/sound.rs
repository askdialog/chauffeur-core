//! The sound of a dictation, from what a microphone gives to what the model takes
//! (`dictation.transcribe`): one channel, 16 kHz, 16 bits. No device here (recording.rs).

use std::f64::consts::PI;

/// Samples a second, as the model takes them.
const MODEL_RATE: u32 = 16_000;
/// How many of the filter's waves are kept on each side of a sample.
const WAVES: f64 = 16.0;

/// The loudness, in decibels under the loudest there is, of a quiet room and of a voice close by.
const QUIET: f32 = -55.0;
const CLOSE: f32 = -15.0;

/// A microphone's channels, one sample of each in turn, made one: their average.
pub fn one_channel(samples: impl Iterator<Item = f32>, channels: u16) -> Vec<f32> {
    let channels = usize::from(channels.max(1));
    let mut one = Vec::with_capacity(samples.size_hint().0 / channels);
    let mut sum = 0.0;
    for (index, sample) in samples.enumerate() {
        sum += sample;
        if index % channels == channels - 1 {
            one.push(sum / channels as f32);
            sum = 0.0;
        }
    }
    one
}

/// The bytes the model takes: 16 bits a sample, little-endian. A sound too loud is flattened.
pub fn for_the_model(sound: &[f32], rate: u32) -> Vec<u8> {
    resampled(sound, rate)
        .into_iter()
        .flat_map(|sample| ((sample.clamp(-1.0, 1.0) * f32::from(i16::MAX)) as i16).to_le_bytes())
        .collect()
}

/// Which sample of a sound at `rate` is where the model's sample `at` is.
pub fn heard_at(at: u32, rate: u32) -> usize {
    (u64::from(at) * u64::from(rate) / u64::from(MODEL_RATE)) as usize
}

/// How loud it is, from 0 in a quiet room to 1 for a voice close by, evenly to the ear.
pub fn loudness(sound: &[f32]) -> f32 {
    let power = sound.iter().map(|sample| sample * sample).sum::<f32>() / sound.len().max(1) as f32;
    let decibels = 10.0 * power.max(f32::MIN_POSITIVE).log10();
    ((decibels - QUIET) / (CLOSE - QUIET)).clamp(0.0, 1.0)
}

/// `sound` at the model's rate, without what is too high for it: taken one sample in three as it is,
/// a hiss at 12 kHz would come back as a whistle at 4 kHz, in the middle of the voice.
fn resampled(sound: &[f32], rate: u32) -> Vec<f32> {
    if rate == MODEL_RATE || sound.is_empty() {
        return sound.to_vec();
    }
    // `down` samples heard make `up` samples kept: 441 make 160 at 44.1 kHz.
    let common = gcd(rate, MODEL_RATE);
    let (up, down) = ((MODEL_RATE / common) as usize, (rate / common) as usize);
    // The highest frequency both rates hold, in waves per sample heard, twice over.
    let cut = f64::from(MODEL_RATE.min(rate)) / f64::from(rate);
    let reach = (WAVES / cut).ceil() as usize;
    // A kept sample falls at one of `up` places between two samples heard: a filter for each.
    let filters: Vec<Vec<f32>> = (0..up)
        .map(|place| filter(place as f64 / up as f64, cut, reach))
        .collect();
    (0..(sound.len() * up).div_ceil(down))
        .map(|kept| {
            let at = kept * down;
            // The filter starts `reach - 1` samples before; what would come before the sound is silence.
            let first = at / up + 1;
            let missing = reach.saturating_sub(first);
            let heard = &sound[(first + missing - reach)..];
            let weights = &filters[at % up][missing..];
            heard.iter().zip(weights).map(|(s, w)| s * w).sum()
        })
        .collect()
}

/// What each sample around counts for in one that falls `after` the sample before it, from `reach - 1`
/// samples before to `reach` after: a windowed sinc, whose weights add up to one.
fn filter(after: f64, cut: f64, reach: usize) -> Vec<f32> {
    let weights: Vec<f64> = (0..2 * reach)
        .map(|index| {
            let away = index as f64 - (reach - 1) as f64 - after;
            let wave = PI * cut * away;
            let sinc = if wave == 0.0 { 1.0 } else { wave.sin() / wave };
            sinc * (0.5 + 0.5 * (PI * away / reach as f64).cos())
        })
        .collect();
    let all: f64 = weights.iter().sum();
    weights.iter().map(|weight| (weight / all) as f32).collect()
}

fn gcd(a: u32, b: u32) -> u32 {
    if b == 0 { a } else { gcd(b, a % b) }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A second of a pure tone.
    fn tone(hertz: f64, rate: u32) -> Vec<f32> {
        (0..rate)
            .map(|n| (0.5 * (2.0 * PI * hertz * f64::from(n) / f64::from(rate)).sin()) as f32)
            .collect()
    }

    /// The samples `for_the_model` writes, its first and last hundredths of a second left out: the
    /// tone starts and ends there all at once.
    fn heard(sound: &[f32], rate: u32) -> Vec<i16> {
        let all: Vec<i16> = for_the_model(sound, rate)
            .as_chunks()
            .0
            .iter()
            .map(|pair| i16::from_le_bytes(*pair))
            .collect();
        all[160..all.len() - 160].to_vec()
    }

    #[test]
    fn the_channels_of_a_microphone_are_made_one() {
        let stereo = [0.5, 0.1, -0.5, 0.5, 1.0, 1.0];
        assert_eq!(one_channel(stereo.into_iter(), 2), [0.3, 0.0, 1.0]);
        assert_eq!(one_channel(stereo.into_iter(), 1), stereo);
        // A frame cut short by the device is left out.
        assert_eq!(one_channel([0.5, 0.5, 0.5].into_iter(), 2), [0.5]);
    }

    #[test]
    fn a_voice_is_the_same_at_the_rate_of_the_model_whatever_the_microphone() {
        for rate in [8_000, 16_000, 22_050, 24_000, 44_100, 48_000, 96_000] {
            let bytes = for_the_model(&tone(440.0, rate), rate);
            assert_eq!(bytes.len(), 2 * 16_000, "{rate} Hz lasts a second too");
            let expected = tone(440.0, 16_000);
            for (n, sample) in heard(&tone(440.0, rate), rate).into_iter().enumerate() {
                let off = f32::from(sample) / f32::from(i16::MAX) - expected[n + 160];
                assert!(off.abs() < 0.005, "{rate} Hz, sample {n}: off by {off}");
            }
        }
    }

    #[test]
    fn a_point_of_what_the_model_takes_is_where_it_was_heard() {
        assert_eq!(heard_at(5, 16_000), 5);
        assert_eq!(heard_at(16_000, 48_000), 48_000);
        assert_eq!(heard_at(160, 44_100), 441);
        // Five minutes, at the highest rate there is.
        assert_eq!(heard_at(5 * 60 * 16_000, 384_000), 5 * 60 * 384_000);
    }

    #[test]
    fn what_is_too_high_for_the_model_does_not_come_back_as_another_sound() {
        for rate in [44_100, 48_000, 96_000] {
            let loudest = heard(&tone(12_000.0, rate), rate)
                .into_iter()
                .map(i16::unsigned_abs)
                .max();
            assert!(loudest.unwrap() < 60, "{rate} Hz leaves {loudest:?}");
        }
    }

    #[test]
    fn a_sound_too_loud_is_flattened_not_turned_over() {
        assert_eq!(for_the_model(&[2.0, -2.0, 0.0], 16_000), {
            let [high, low] = [i16::MAX, -i16::MAX].map(i16::to_le_bytes);
            [high, low, [0, 0]].concat()
        });
    }

    #[test]
    fn nothing_recorded_is_nothing_to_write_down() {
        assert!(for_the_model(&[], 48_000).is_empty());
        assert_eq!(for_the_model(&[0.1], 48_000).len(), 2);
    }

    #[test]
    fn loudness_goes_from_a_quiet_room_to_a_voice_close_by() {
        let at = |loudest: f32| {
            loudness(
                &tone(200.0, 16_000)
                    .iter()
                    .map(|s| s * 2.0 * loudest)
                    .collect::<Vec<_>>(),
            )
        };
        assert_eq!(loudness(&[]), 0.0);
        assert_eq!(at(0.0), 0.0);
        assert_eq!(at(0.001), 0.0);
        let (far, near) = (at(0.02), at(0.1));
        assert!(0.2 < far && far < near && near < 0.9, "{far} {near}");
        assert_eq!(at(1.0), 1.0);
    }
}
