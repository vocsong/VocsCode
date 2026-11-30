import { isNotificationSound, type NotificationSound } from '../../shared/notification-sounds';

type Note = [frequency: number, offset: number, duration: number, wave?: OscillatorType];
const patterns: Record<Exclude<NotificationSound, 'off'>, Note[]> = {
  chime: [[523.25, 0, 0.15], [659.25, 0.10, 0.16], [783.99, 0.20, 0.28]],
  bell: [[880, 0, 0.48], [1760, 0, 0.16]],
  pop: [[660, 0, 0.08], [990, 0.075, 0.13]],
  pulse: [[440, 0, 0.14, 'triangle'], [330, 0.19, 0.22, 'triangle']],
  dew: [[1174.66, 0, 0.12], [783.99, 0.065, 0.23]],
  marimba: [[392, 0, 0.13, 'triangle'], [523.25, 0.12, 0.15, 'triangle'], [587.33, 0.24, 0.18, 'triangle']],
  ripple: [[698.46, 0, 0.17], [587.33, 0.11, 0.17], [523.25, 0.22, 0.30]],
  beacon: [[523.25, 0, 0.11, 'triangle'], [523.25, 0.16, 0.11, 'triangle'], [1046.50, 0.32, 0.22]]
};

let context: AudioContext | undefined;
let playingUntil = 0;

/** Same short, quiet cues for Settings previews and live desktop events. */
export async function playNotificationSound(sound: NotificationSound): Promise<boolean> {
  if (!isNotificationSound(sound) || sound === 'off') return false;
  try {
    const audio = context ??= new AudioContext();
    if (audio.state === 'suspended') await audio.resume();
    if (audio.state !== 'running') return false;
    // Rapid events may overlap, but don't stack an unbounded number of voices.
    const start = audio.currentTime + 0.01;
    if (playingUntil > start) {
      // Fade a previous cue before starting the new one, including when previewing rapidly.
      activeLevel?.gain.cancelAndHoldAtTime(start);
      activeLevel?.gain.linearRampToValueAtTime(0, start + 0.01);
    }
    const output = audio.createGain();
    output.gain.value = 0.12;
    output.connect(audio.destination);
    activeLevel = output;
    playingUntil = start;
    const notes = patterns[sound];
    let pending = notes.length;
    for (const [frequency, offset, duration, wave] of notes) {
      const at = start + offset;
      const osc = audio.createOscillator();
      const envelope = audio.createGain();
      osc.type = wave ?? 'sine';
      osc.frequency.value = frequency;
      envelope.gain.setValueAtTime(0, at);
      envelope.gain.linearRampToValueAtTime(frequency === 1760 ? 0.22 : 0.7, at + 0.01);
      envelope.gain.exponentialRampToValueAtTime(0.001, at + duration);
      osc.connect(envelope).connect(output);
      osc.onended = () => {
        osc.disconnect();
        envelope.disconnect();
        if (--pending === 0) {
          output.disconnect();
          if (activeLevel === output) activeLevel = undefined;
        }
      };
      osc.start(at);
      osc.stop(at + duration);
      playingUntil = Math.max(playingUntil, at + duration);
    }
    return true;
  } catch {
    // An unavailable audio device should not interrupt the work session.
    return false;
  }
}

let activeLevel: GainNode | undefined;
