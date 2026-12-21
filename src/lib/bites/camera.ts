/**
 * The camera behind the Bites recorder. The camera is drawn on a 720x1280
 * canvas and the canvas is recorded, so what's on screen is what's recorded,
 * and shots from both cameras have the same size and the right way up.
 */

/** Recorded Bites only: a chosen video can be as long as any Bite. */
export const MAX_RECORDED_SECONDS = 15;
/** Less room than this left isn't worth recording into. */
export const FULL_SECONDS = MAX_RECORDED_SECONDS - 0.2;
export const WIDTH = 720;
export const HEIGHT = 1280;

/** H.264 only. Any other picture would have to be encoded again, which is slow. */
const FORMATS = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1.42E01F,mp4a.40.2',
  'video/mp4;codecs=avc1.64001F,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4;codecs=avc1.42E01F,opus',
  'video/webm;codecs=h264,opus'
];
const SOUND_BITRATE = 128_000;
/**
 * To stay within 10 MB for 15 seconds. Safari goes well over what it's asked
 * for: an iPhone asked for 4 Mbps recorded 6.6 to 7.5.
 */
const pictureBitrate = () => (/Apple/.test(navigator.vendor) ? 2_500_000 : 4_000_000);
const STOP_MS = 6000;
const BLINK_MS = 500;
/** Let go sooner than this, and it was a tap. */
export const TAP_MS = 300;
/** Shorter than this is a slip of the finger. */
const MIN_SHOT_SECONDS = 0.2;

async function encodesAac(): Promise<boolean> {
  try {
    const config = {
      codec: 'mp4a.40.2',
      sampleRate: 48_000,
      numberOfChannels: 2,
      bitrate: SOUND_BITRATE
    };
    return !!(await AudioEncoder.isConfigSupported(config)).supported;
  } catch {
    return false;
  }
}

/** What to record in so that the result can be posted, or null. */
export async function recordingFormat(): Promise<string | null> {
  if (
    typeof MediaRecorder === 'undefined' ||
    !navigator.mediaDevices?.getUserMedia ||
    !HTMLCanvasElement.prototype.captureStream
  )
    return null;
  for (const format of FORMATS)
    if (MediaRecorder.isTypeSupported(format) && (!/opus/.test(format) || (await encodesAac())))
      return format;
  return null;
}

export type CameraState =
  | 'opening'
  | 'ready'
  | 'recording'
  | 'stopping'
  /** It was on and went away: a call, another app. */
  | 'lost'
  | 'refused'
  | 'busy'
  | 'none';

export interface CameraView {
  state: CameraState;
  /** Recording without sound: the microphone is refused, missing or taken. */
  silent: boolean;
  front: boolean;
  canFlip: boolean;
}

interface Hooks {
  onChange: (view: CameraView) => void;
  onShot: (blob: Blob, seconds: number) => void;
  onNoShot: () => void;
}

const nameOf = (error: unknown) => (error as Error)?.name ?? '';
const stopAll = (stream: MediaStream | null) => stream?.getTracks().forEach((t) => t.stop());

/** Stored by the browser as refused, so asking again can only fail. */
async function cameraRefused(): Promise<boolean> {
  try {
    const name = 'camera' as PermissionName;
    return (await navigator.permissions.query({ name })).state === 'denied';
  } catch {
    return false;
  }
}

async function getStream(
  front: boolean,
  audio: boolean,
  left: () => boolean
): Promise<MediaStream> {
  const wanted = front ? 'user' : 'environment';
  const size = { width: { ideal: 1280 }, height: { ideal: 720 } };
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio,
      video: { ...size, facingMode: { exact: wanted } }
    });
  } catch (error) {
    // A computer's camera faces nowhere in particular.
    const elsewhere = ['OverconstrainedError', 'NotFoundError'].includes(nameOf(error));
    if (left() || !elsewhere) throw error;
    return navigator.mediaDevices.getUserMedia({ audio, video: { ...size, facingMode: wanted } });
  }
}

export class BiteCamera {
  view: CameraView = { state: 'opening', silent: false, front: false, canFlip: false };
  private stream: MediaStream | null = null;
  private sound: AudioContext | null = null;
  private desk: MediaStreamAudioDestinationNode | null = null;
  private microphone: AudioNode | null = null;
  private picture: MediaStreamTrack | null = null;
  private frame = 0;
  private recorder: MediaRecorder | null = null;
  private startedAt = 0;
  private limit: ReturnType<typeof setTimeout> | undefined;
  private stopped: Promise<void> = Promise.resolve();
  /** Goes up each time the camera is opened or closed: what was asked before is stale. */
  private turn = 0;

  constructor(
    private format: string,
    private canvas: HTMLCanvasElement,
    private video: HTMLVideoElement,
    private hooks: Hooks
  ) {}

  private show(changes: Partial<CameraView>) {
    this.view = { ...this.view, ...changes };
    this.hooks.onChange(this.view);
  }

  async open(front = this.view.front): Promise<void> {
    this.release();
    const turn = this.turn;
    const left = () => turn !== this.turn;
    this.show({ state: 'opening', front });
    this.sound ??= new AudioContext();
    if (!this.desk) {
      this.desk = this.sound.createMediaStreamDestination();
      // Silence, so there's a sound track even without a microphone: given one with
      // nothing in it, Chrome records nothing at all.
      const silence = this.sound.createConstantSource();
      silence.offset.value = 0;
      silence.connect(this.desk);
      silence.start();
    }
    void this.sound.resume().catch(() => {});

    let stream: MediaStream;
    let silent = false;
    try {
      stream = await getStream(front, true, left).catch(async (error) => {
        const refused = nameOf(error) === 'NotAllowedError' && (await cameraRefused());
        if (left() || refused) throw error;
        // It may only be the microphone.
        const pictureOnly = await getStream(front, false, left);
        silent = true;
        return pictureOnly;
      });
    } catch (error) {
      if (turn !== this.turn) return;
      console.warn('[Bites] No camera:', error);
      const name = nameOf(error);
      const refused = name === 'NotAllowedError' || name === 'SecurityError';
      const missing = name === 'NotFoundError' || name === 'OverconstrainedError';
      return this.show({ state: refused ? 'refused' : missing ? 'none' : 'busy' });
    }
    // Left while the browser was asking: nothing may stay on.
    if (turn !== this.turn) return stopAll(stream);

    this.stream = stream;
    this.video.srcObject = stream;
    await this.video.play().catch(() => {});
    const inputs = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    if (turn !== this.turn) return;
    if (stream.getAudioTracks().length) {
      this.microphone = this.sound.createMediaStreamSource(stream);
      this.microphone.connect(this.desk);
    }
    for (const track of stream.getTracks()) {
      const gone = () => track.readyState === 'ended' || track.muted;
      const lost = async () => {
        if (turn !== this.turn || !gone()) return;
        await this.stop();
        if (turn === this.turn && gone()) this.show({ state: 'lost' });
      };
      track.onended = lost;
      // It can be a blink, as when the sound goes to another speaker.
      track.onmute = () => setTimeout(lost, BLINK_MS);
      track.onunmute = () => {
        const back = stream.getTracks().every((t) => t.readyState === 'live' && !t.muted);
        if (turn === this.turn && this.view.state === 'lost' && back) this.show({ state: 'ready' });
      };
    }
    this.draw();
    const canFlip = inputs.filter((d) => d.kind === 'videoinput').length > 1;
    this.show({ state: 'ready', silent, canFlip });
  }

  private draw = () => {
    this.frame = requestAnimationFrame(this.draw);
    const { videoWidth: w, videoHeight: h, readyState } = this.video;
    if (!w || !h || readyState < 2) return;
    const scale = Math.max(WIDTH / w, HEIGHT / h);
    const [dw, dh] = [w * scale, h * scale];
    this.canvas
      .getContext('2d')
      ?.drawImage(this.video, (WIDTH - dw) / 2, (HEIGHT - dh) / 2, dw, dh);
  };

  /** Seconds into the shot being recorded. */
  get elapsed(): number {
    return this.startedAt ? (performance.now() - this.startedAt) / 1000 : 0;
  }

  /** Call from a tap: iPhones only let sound start from one. */
  start(maxSeconds: number): void {
    if (this.view.state !== 'ready' || maxSeconds < MIN_SHOT_SECONDS) return;
    void this.sound?.resume().catch(() => {});
    this.picture ??= this.canvas.captureStream(30).getVideoTracks()[0];
    // With sound that isn't running, iPhones never finish the recording.
    const sound = this.sound?.state === 'running' ? this.desk!.stream.getAudioTracks() : [];
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(new MediaStream([this.picture, ...sound]), {
        mimeType: this.format,
        videoBitsPerSecond: pictureBitrate(),
        audioBitsPerSecond: SOUND_BITRATE
      });
      this.recorder = recorder;
      this.record(recorder, maxSeconds);
    } catch (error) {
      console.error('[Bites] Not recording:', error);
      this.hooks.onNoShot();
      return;
    }
    this.show({ state: 'recording', silent: !this.microphone || !sound.length });
  }

  private record(recorder: MediaRecorder, maxSeconds: number) {
    const parts: Blob[] = [];
    const askedAt = performance.now();
    let held = 0;
    let seconds = 0;
    recorder.ondataavailable = (e) => e.data.size && parts.push(e.data);
    recorder.onstart = () => {
      if (this.recorder !== recorder || this.view.state !== 'recording') return;
      this.startedAt = performance.now();
      this.limit = setTimeout(() => void this.stop(), maxSeconds * 1000);
    };
    this.stopped = new Promise<void>((done) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        clearTimeout(timer);
        recorder.onstop = recorder.onerror = null;
        if (this.recorder === recorder) this.recorder = null;
        const blob = new Blob(parts, { type: recorder.mimeType || this.format });
        if (blob.size && seconds >= MIN_SHOT_SECONDS) this.hooks.onShot(blob, seconds);
        // A slip was the person's doing. Nothing at all wasn't, nor a recorder that
        // was still starting when they let go.
        else if (!blob.size || held >= TAP_MS) this.hooks.onNoShot();
        if (this.view.state === 'stopping') this.show({ state: 'ready' });
        done();
      };
      recorder.onstop = recorder.onerror = () => {
        seconds ||= Math.min(this.elapsed, maxSeconds);
        this.startedAt = 0;
        clearTimeout(this.limit);
        if (this.view.state === 'recording') this.show({ state: 'stopping' });
        finish();
      };
      this.ending = () => {
        held = performance.now() - askedAt;
        seconds = Math.min(this.elapsed, maxSeconds);
        this.startedAt = 0;
        clearTimeout(this.limit);
        timer = setTimeout(finish, STOP_MS);
        try {
          recorder.stop();
        } catch {
          finish();
        }
      };
    });
    recorder.start();
  }
  private ending: () => void = () => {};

  /** Resolves once the shot has been handed over. */
  stop(): Promise<void> {
    if (this.view.state === 'recording') {
      this.show({ state: 'stopping' });
      this.ending();
    }
    return this.stopped;
  }

  private release() {
    this.turn++;
    cancelAnimationFrame(this.frame);
    this.microphone?.disconnect();
    this.microphone = null;
    stopAll(this.stream);
    this.stream = null;
    this.video.srcObject = null;
  }

  /** Camera and microphone off, at once. A shot being recorded ends first. */
  async pause(): Promise<void> {
    const ended = this.stop();
    this.release();
    this.show({ state: 'opening' });
    await ended;
  }

  async close(): Promise<void> {
    await this.pause();
    this.picture?.stop();
    this.picture = null;
    await this.sound?.close().catch(() => {});
    this.sound = this.desk = null;
  }
}
