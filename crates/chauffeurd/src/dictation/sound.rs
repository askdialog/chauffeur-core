//! The sound of a dictation: where it is cut, what of it is left out, and the files the program
//! reads. Read whole, a long dictation takes more time and memory, and comes back with more mistakes,
//! than in pieces cut where nobody speaks (docs/adr/dictation-on-this-computer.md).

/// Samples in a second.
pub const RATE: usize = 16_000;
/// What a piece of a long dictation aims at. All of them take as long as the longest one they are
/// read with: they are cut about even.
const PIECE: usize = 15 * RATE;
/// The longest piece, a third over.
const LONGEST: usize = 20 * RATE;
/// What one process is given, each piece counted as the longest of them: it holds all of it in memory
/// at once.
const AT_ONCE: usize = 4 * LONGEST;
/// The grain at which the loudness is looked at: a fiftieth of a second.
const FRAME: usize = RATE / 50;
/// Frames of the silence a cut falls in the middle of: 300 ms.
const SILENCE: usize = 15;
/// What is as quiet as the quietest moment: twice its power, 3 dB.
const AS_QUIET: f64 = 2.0;
/// Frames a voice lasts, at least: a tenth of a second. The click of a key does not.
const TENTH: usize = 5;
/// How far out of the background a voice is taken for one, in dB: a third of what its loudest moment
/// is at, within these. Less keeps the noises of the room around it; more drops what is said low.
const VOICE: (f64, f64) = (4.0, 8.0);
/// Frames kept before the first voice of a piece and after its last one, which start and end low:
/// 300 ms.
const AROUND: usize = 15;

/// What there is to write down of a dictation: its pieces in which someone speaks, by process.
pub fn spoken(sound: &[i16]) -> Vec<Vec<&[i16]>> {
    let mut groups: Vec<Vec<&[i16]>> = Vec::new();
    let voices = pieces(sound).into_iter().map(voiced);
    for voice in voices.filter(|voice| !voice.is_empty()) {
        let fits = |group: &&mut Vec<&[i16]>| {
            let lengths = group.iter().map(|piece| piece.len());
            lengths.fold(voice.len(), usize::max) * (group.len() + 1) <= AT_ONCE
        };
        match groups.last_mut().filter(fits) {
            Some(group) => group.push(voice),
            None => groups.push(vec![voice]),
        }
    }
    groups
}

/// A sound as a WAV file.
pub fn wav(sound: &[i16]) -> Vec<u8> {
    let (rate, size) = (RATE as u32, (sound.len() * 2) as u32);
    let mut file = Vec::with_capacity(44 + sound.len() * 2);
    file.extend_from_slice(b"RIFF");
    file.extend_from_slice(&(36 + size).to_le_bytes());
    file.extend_from_slice(b"WAVEfmt ");
    file.extend_from_slice(&16u32.to_le_bytes());
    // Plain samples, of one channel.
    file.extend_from_slice(&1u16.to_le_bytes());
    file.extend_from_slice(&1u16.to_le_bytes());
    file.extend_from_slice(&rate.to_le_bytes());
    file.extend_from_slice(&(rate * 2).to_le_bytes());
    file.extend_from_slice(&2u16.to_le_bytes());
    file.extend_from_slice(&16u16.to_le_bytes());
    file.extend_from_slice(b"data");
    file.extend_from_slice(&size.to_le_bytes());
    file.extend(sound.iter().flat_map(|sample| sample.to_le_bytes()));
    file
}

/// `sound` in pieces of `LONGEST` at most, each cut in a silence near its even share of what is left,
/// between two thirds of it and a third over: of the quietest moments there, the nearest. Where nobody
/// stops speaking, that is between two words.
fn pieces(sound: &[i16]) -> Vec<&[i16]> {
    let powers = powers(sound);
    let around = |frame: usize| -> f64 {
        let (before, after) = (frame - SILENCE / 2, frame + SILENCE / 2);
        powers[before..=after].iter().sum()
    };
    let mut pieces = Vec::new();
    let mut last = 0;
    let mut count = sound.len().div_ceil(PIECE);
    while sound.len() - last > LONGEST {
        let left = sound.len() - last;
        count = count.max(left.div_ceil(LONGEST));
        let share = left / count;
        let even = (last + share) / FRAME;
        let latest = last + LONGEST.min(share * 4 / 3);
        let near = (last + share * 2 / 3) / FRAME..latest / FRAME;
        let quietest = near.clone().map(around).fold(f64::INFINITY, f64::min);
        let quiet = near.filter(|frame| around(*frame) <= quietest * AS_QUIET);
        let nearest = quiet.min_by_key(|frame| frame.abs_diff(even));
        let cut = nearest.expect("the quietest is one of them") * FRAME;
        pieces.push(&sound[last..cut]);
        last = cut;
        count -= 1;
    }
    pieces.push(&sound[last..]);
    pieces
}

/// A piece without the silence before its first voice and after its last one; nothing when no one
/// speaks in it. Left in a long silence, a short word is often lost on the model, and a silence comes
/// back as a "Thank you." nobody said. A pause between two voices stays as it is: once it is made
/// short, the model loses more of the words said alone after a sentence.
fn voiced(piece: &[i16]) -> &[i16] {
    let powers = powers(piece);
    let lowest = |tenth: &[f64]| tenth.iter().copied().fold(f64::INFINITY, f64::min);
    let level = |tenth: &[f64]| 10.0 * (lowest(tenth) + 1e-12).log10();
    let levels: Vec<f64> = powers.windows(TENTH).map(level).collect();
    let mut sorted = levels.clone();
    sorted.sort_by(f64::total_cmp);
    let (Some(background), Some(loudest)) = (sorted.get(levels.len() / 10), sorted.last()) else {
        return &[];
    };
    let voice = background + ((loudest - background) / 3.0).clamp(VOICE.0, VOICE.1);
    let heard = |level: &f64| *level >= voice;
    let (Some(first), Some(last)) = (
        levels.iter().position(heard),
        levels.iter().rposition(heard),
    ) else {
        return &[];
    };
    let end = piece.len().min((last + TENTH + AROUND) * FRAME);
    &piece[first.saturating_sub(AROUND) * FRAME..end]
}

/// The mean power of each frame, full scale being 1, in the band a voice is heard in, 250 to 4,000 Hz
/// or so: neither the rumble of a room nor the hiss of a microphone hides one there.
fn powers(sound: &[i16]) -> Vec<f64> {
    let mut sums = vec![0];
    let mut sum = 0;
    for sample in sound {
        sum += i64::from(*sample);
        sums.push(sum);
    }
    let mean = |at: usize, around: usize| {
        let (start, end) = (at.saturating_sub(around), sound.len().min(at + around));
        (sums[end] - sums[start]) as f64 / (end - start) as f64
    };
    let power = |at: usize| ((mean(at, 2) - mean(at, 32)) / 32_768.0).powi(2);
    let frame = |start: usize| (start..start + FRAME).map(power).sum::<f64>() / FRAME as f64;
    (0..sound.len() / FRAME)
        .map(|at| frame(at * FRAME))
        .collect()
}

/// Only commit a prefix whose text we can decode independently. At the window
/// limit prefer a quiet cut, leaving enough context on either side.
pub(super) fn preview_cut(sound: &[i16]) -> usize {
    let voice = voiced(sound);
    let end = if voice.is_empty() {
        0
    } else {
        (voice.as_ptr() as usize - sound.as_ptr() as usize) / 2 + voice.len()
    };
    if sound.len() >= end + AROUND * FRAME && sound.len() >= 2 * AROUND * FRAME {
        return if end == 0 {
            sound.len() - AROUND * FRAME
        } else {
            end
        };
    }
    if sound.len() < LONGEST {
        return 0;
    }
    let levels = powers(sound);
    (10 * RATE / FRAME..18 * RATE / FRAME)
        .min_by(|a, b| {
            let power = |i: usize| levels[i - 7..=i + 7].iter().sum::<f64>();
            power(*a).total_cmp(&power(*b))
        })
        .expect("a nonempty interval")
        * FRAME
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A voice as far as loudness goes: syllables, four a second, over a background.
    fn voice(seconds: f64) -> Vec<i16> {
        let sample = |at: usize| {
            let time = at as f64 / RATE as f64;
            let syllable = (time * 4.0 * std::f64::consts::PI).sin().powi(2);
            ((time * 1_400.0).sin() * syllable * 8_000.0) as i16 + (at % 7) as i16
        };
        (0..(seconds * RATE as f64) as usize).map(sample).collect()
    }

    fn silence(seconds: f64) -> Vec<i16> {
        room(seconds, 20.0, Room::Hisses)
    }

    #[derive(Clone, Copy, Debug)]
    enum Room {
        Hisses,
        Rumbles,
    }

    /// What a microphone hears where nobody speaks, the same each time, up to about `loud`.
    fn room(seconds: f64, loud: f64, room: Room) -> Vec<i16> {
        let (mut seed, mut rumble) = (1u32, 0.0);
        let sample = |_| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            let hiss = f64::from(seed) / f64::from(u32::MAX) * 2.0 - 1.0;
            rumble = rumble * 0.98 + hiss * 0.2;
            match room {
                Room::Hisses => (hiss * loud) as i16,
                Room::Rumbles => (rumble * loud) as i16,
            }
        };
        (0..(seconds * RATE as f64) as usize).map(sample).collect()
    }

    /// `over` said in `sound`, from its sample `at` on.
    fn say(sound: &mut [i16], at: usize, over: &[i16]) {
        for (sample, said) in sound[at..].iter_mut().zip(over) {
            *sample += said;
        }
    }

    /// One syllable, as loud as `loud` in its middle.
    fn word(seconds: f64, loud: f64) -> Vec<i16> {
        let sample = |at: usize| {
            let time = at as f64 / RATE as f64;
            let syllable = (time / seconds * std::f64::consts::PI).sin().powi(2);
            ((time * 1_400.0).sin() * syllable * loud) as i16
        };
        (0..(seconds * RATE as f64) as usize).map(sample).collect()
    }

    fn seconds(pieces: &[&[i16]]) -> Vec<f64> {
        let length = |piece: &&[i16]| (piece.len() as f64 / RATE as f64 * 10.0).round() / 10.0;
        pieces.iter().map(length).collect()
    }

    #[test]
    fn a_short_dictation_is_left_whole() {
        let sound = voice(20.0);
        assert_eq!(spoken(&sound), [[&sound[..]]]);
    }

    #[test]
    fn a_long_dictation_is_cut_in_its_silences_and_loses_nothing() {
        let sound = [
            voice(12.0),
            silence(1.0),
            voice(13.0),
            silence(0.6),
            voice(9.0),
        ]
        .concat();
        let cut = pieces(&sound);
        assert_eq!(cut.concat(), sound);
        let lengths = seconds(&cut);
        assert_eq!(lengths.len(), 3, "{lengths:?}");
        assert!((12.0..=13.0).contains(&lengths[0]), "{lengths:?}");
        let second = lengths[0] + lengths[1];
        assert!((26.0..=26.6).contains(&second), "{lengths:?}");
    }

    #[test]
    fn the_pieces_of_a_long_dictation_are_about_even() {
        // A breath every four seconds or so.
        for length in [21, 31, 43, 59, 95, 180] {
            let breath = [voice(3.7), silence(0.4)].concat();
            let sound: Vec<i16> = breath.iter().copied().cycle().take(length * RATE).collect();
            let lengths = seconds(&pieces(&sound));
            let longest = lengths.iter().copied().fold(0.0, f64::max);
            let waste = longest * lengths.len() as f64 / length as f64;
            assert!(longest <= 20.0 && waste < 1.35, "{waste}: {lengths:?}");
        }
    }

    #[test]
    fn ten_minutes_without_a_breath_are_cut_all_the_same() {
        let sound = voice(600.0);
        let cut = pieces(&sound);
        assert_eq!(cut.concat().len(), sound.len());
        assert!(cut.len() >= 40);
        assert!(cut.iter().all(|piece| piece.len() <= LONGEST));
        let groups = spoken(&sound);
        assert!(groups.iter().all(|group| held(group) <= AT_ONCE));
        assert_eq!(groups.concat().concat().len(), sound.len());
    }

    /// What a process holds of its pieces.
    fn held(group: &Vec<&[i16]>) -> usize {
        group.len() * group.iter().map(|piece| piece.len()).max().unwrap()
    }

    #[test]
    fn a_process_is_not_given_many_short_pieces_with_a_long_one() {
        // A sentence, then one word every fifteen seconds for the rest of ten minutes.
        let mut sound = silence(600.0);
        say(&mut sound, 0, &voice(14.0));
        for quarter in 1..40 {
            say(&mut sound, (quarter * 15 + 7) * RATE, &word(0.4, 8_000.0));
        }
        let groups = spoken(&sound);
        assert_eq!(groups.concat().len(), 40);
        let most = groups.iter().map(held).max().unwrap();
        assert!(most <= AT_ONCE, "{most}");
    }

    /// Where the only piece of `sound` starts and ends.
    fn kept(sound: &[i16]) -> (usize, usize) {
        let pieces = spoken(sound).concat();
        assert_eq!(pieces.len(), 1);
        let start = (pieces[0].as_ptr() as usize - sound.as_ptr() as usize) / size_of::<i16>();
        (start, start + pieces[0].len())
    }

    #[test]
    fn a_short_word_in_a_long_silence_is_kept_and_little_else() {
        let words = [(0.25, 8_000.0), (0.5, 8_000.0), (0.25, 300.0), (0.5, 300.0)];
        for (noise, loud) in [(Room::Hisses, 60.0), (Room::Rumbles, 200.0)] {
            for seconds in [3, 8, 15, 60] {
                let room = room(seconds as f64, loud, noise);
                for (length, voice) in words {
                    let word = word(length, voice);
                    let latest = room.len() - word.len();
                    for at in [0, latest / 2, latest] {
                        let case =
                            format!("{length} s, {voice}, at {at} of {seconds} s, {noise:?}");
                        let mut sound = room.clone();
                        say(&mut sound, at, &word);
                        let (start, end) = kept(&sound);
                        assert!(start <= at && at + word.len() <= end, "{case}: cut short");
                        assert!(end - start <= word.len() + RATE, "{case}: too much");
                    }
                }
            }
        }
    }

    #[test]
    fn what_stirs_in_a_room_goes_with_its_silence() {
        // Twice as loud, 6 dB, every other fifth of a second.
        let mut sound = silence(15.0);
        for stir in sound.chunks_mut(RATE / 5).step_by(2) {
            stir.iter_mut().for_each(|sample| *sample *= 2);
        }
        let word = word(0.4, 8_000.0);
        say(&mut sound, 9 * RATE, &word);
        let (start, end) = kept(&sound);
        assert!(start <= 9 * RATE && 9 * RATE + word.len() <= end);
        assert!(end - start <= word.len() + RATE, "{start} to {end}");
    }

    #[test]
    fn a_key_pressed_is_not_a_voice() {
        // Down, then up: two clicks of a fiftieth of a second.
        let click: Vec<i16> = room(0.02, 12_000.0, Room::Hisses);
        let press = |sound: &mut [i16], at: usize| {
            say(sound, at, &click);
            say(sound, at + RATE / 10, &click);
        };
        let mut nobody = silence(4.0);
        press(&mut nobody, 0);
        press(&mut nobody, 3 * RATE);
        assert!(spoken(&nobody).is_empty());
        let mut someone = silence(8.0);
        say(&mut someone, RATE, &voice(3.0));
        press(&mut someone, 7 * RATE);
        let (_, end) = kept(&someone);
        assert!((4 * RATE..5 * RATE).contains(&end), "{end}");
    }

    #[test]
    fn a_pause_between_two_voices_stays_as_it_is() {
        let mut sound = silence(15.0);
        say(&mut sound, 3 * RATE, &word(0.3, 8_000.0));
        say(&mut sound, 10 * RATE, &word(0.4, 300.0));
        let (start, end) = kept(&sound);
        assert!((2 * RATE..=3 * RATE).contains(&start), "{start}");
        assert!((10 * RATE..=11 * RATE).contains(&end), "{end}");
    }

    #[test]
    fn a_sentence_is_kept_whole_in_a_loud_room() {
        for noise in [Room::Hisses, Room::Rumbles] {
            let mut sound = room(14.0, 2_000.0, noise);
            say(&mut sound, 0, &voice(14.0));
            assert_eq!(spoken(&sound), [[&sound[..]]], "{noise:?}");
        }
    }

    #[test]
    fn a_dictation_in_which_nobody_speaks_gives_nothing_to_write_down() {
        assert!(spoken(&[]).is_empty());
        assert!(spoken(&silence(0.1)).is_empty());
        assert!(spoken(&silence(45.0)).is_empty());
        assert!(spoken(&room(45.0, 2_000.0, Room::Hisses)).is_empty());
        assert!(spoken(&room(5.0, 2_000.0, Room::Rumbles)).is_empty());
        assert!(spoken(&vec![0; 3 * RATE]).is_empty());
    }

    #[test]
    fn a_voice_far_from_the_microphone_is_written_down() {
        let far = |sample: i16| sample / 100;
        let sound: Vec<i16> = voice(6.0).into_iter().map(far).collect();
        assert_eq!(spoken(&sound).len(), 1);
    }

    #[test]
    fn a_wav_file_says_what_it_holds() {
        let file = wav(&[1, -2, 3]);
        assert_eq!(file.len(), 44 + 6);
        assert_eq!(&file[..4], b"RIFF");
        assert_eq!(file[4..8], 42u32.to_le_bytes());
        assert_eq!(file[24..28], 16_000u32.to_le_bytes());
        assert_eq!(file[40..44], 6u32.to_le_bytes());
        assert_eq!(file[44..], [1, 0, 254, 255, 3, 0]);
    }
}
