/**
 * The kitchen timer's bell: the same egg timer ring as the iOS and Android apps.
 */

import bellUrl from '$lib/assets/timer_bell.mp3';

/** The recording plays twice, as it does on iOS: just under a minute. */
const PLAYS = 2;

export class TimerBell {
  private file: Promise<ArrayBuffer> | null = null;
  private sound: AudioBuffer | null = null;
  private source: AudioBufferSourceNode | null = null;
  private stopTimeout: ReturnType<typeof setTimeout> | null = null;
  private ringId = 0;

  /** Fetches the sound ahead of time, so a timer still rings if the connection drops. */
  load(): Promise<ArrayBuffer> {
    this.file ??= fetch(bellUrl)
      .then((response) => {
        if (!response.ok) throw new Error(`Timer bell: HTTP ${response.status}`);
        return response.arrayBuffer();
      })
      .catch((error) => {
        this.file = null; // Lets the next call try again.
        throw error;
      });
    return this.file;
  }

  /** Rings until the recording has played twice or `stop()`. Rejects if it can't load. */
  async ring(context: AudioContext): Promise<void> {
    this.stop();
    const id = this.ringId;
    // Decoding empties the buffer it is given, so it gets a copy.
    this.sound ??= await context.decodeAudioData((await this.load()).slice(0));
    if (id !== this.ringId) return; // Stopped, or rung again, while loading.

    const source = context.createBufferSource();
    source.buffer = this.sound;
    source.loop = true;
    source.connect(context.destination);
    source.start();
    this.source = source;
    // By the clock, not the audio: a blocked context would otherwise ring whenever it's unblocked.
    this.stopTimeout = setTimeout(() => this.stop(), this.sound.duration * PLAYS * 1000);
  }

  stop(): void {
    this.ringId++;
    if (this.stopTimeout) clearTimeout(this.stopTimeout);
    this.stopTimeout = null;
    this.source?.stop();
    this.source?.disconnect();
    this.source = null;
  }
}
