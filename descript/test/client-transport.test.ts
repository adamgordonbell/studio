/** client-transport.test.ts — the transport over a fake page: what plays, and from which window,
 *  when a load is overtaken or refused. */
import { beforeEach, expect, it, vi } from "vitest";
import { createTransport } from "../client/widgets/transport.js";
import { exec, register } from "../client/registry.js";
import { store } from "../client/store.js";
import { sounds } from "../client/transport-tick.js";
import { asComp, asSeq } from "../client/time.js";

const PB = store.state.playback, V = store.state.view;
const comp = (): boolean => sounds(PB.going, "comp"), src = (): boolean => sounds(PB.going, "src");
const box = (): Record<string, unknown> => ({ style: {}, classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() }, addEventListener: vi.fn(), select: vi.fn(), value: "", clientWidth: 800 });
const page: Record<string, ReturnType<typeof box>> = {};

class FakeAudio extends EventTarget {
  static made: FakeAudio[] = [];
  src = ""; currentTime = 0; ended = false; playing = false; playbackRate = 1; defaultPlaybackRate = 1;
  onloadedmetadata: (() => void) | null = null; onerror: (() => void) | null = null;
  constructor() { super(); FakeAudio.made.push(this); }
  get paused(): boolean { return !this.playing; }
  /** Its window is played to the end. */
  runOut(): void { this.currentTime = 60; this.ended = true; this.playing = false; this.dispatchEvent(new Event("ended")); }
  load(): void { this.ended = false; queueMicrotask(() => this.onloadedmetadata?.()); }
  play(): Promise<void> { this.playing = true; return Promise.resolve(); }
  pause(): void { this.playing = false; this.dispatchEvent(new Event("pause")); }
}

/** Requests in the order made; each is answered by hand. */
const asked: { url: string; answer: (r: Response) => void }[] = [];
const wav = (): Response => new Response(new Blob(["RIFF"]));
const refusal = (): Response => new Response(JSON.stringify({ error: "no such comp" }), { status: 500 });
let frame: () => void = () => {};
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const failures: string[] = [];

vi.stubGlobal("window", {});
vi.stubGlobal("Audio", FakeAudio);
vi.stubGlobal("document", { querySelector: (q: string) => (page[q] ??= box()) });
vi.stubGlobal("requestAnimationFrame", (f: () => void) => { frame = f; });
vi.stubGlobal("fetch", (url: string) => new Promise<Response>((answer) => asked.push({ url, answer })));
process.on("unhandledRejection", (e) => failures.push((e as Error).message));

const jumpTo = vi.fn();
const nothing = (): void => {};
const transport = createTransport({ draw: nothing, compToX: () => 0, clampScroll: nothing, ensureVisible: nothing, jumpTo, musicLoaded: nothing });
register(transport.widget);
transport.widget.mount?.({ drawSrc: nothing } as never);

beforeEach(() => {
  transport.dropAudioWindows();
  asked.length = 0; failures.length = 0; jumpTo.mockClear();
  V.total = asComp(5000); V.comp = "ep"; V.segs = []; PB.rate = 2; PB.srcFocus = false; PB.headC = asComp(0);
});
/** Play the comp from `c` with its first window in. */
async function playFrom(c: number): Promise<FakeAudio> {
  transport.startAt(asComp(c)); await settled();
  asked.at(-1)!.answer(wav()); await settled();
  return FakeAudio.made.find((a) => a.playing)!;
}

it("the go-to box takes h:mm:ss, and a typo goes nowhere", () => {
  const g = (page["#goto"] ??= box());
  g.value = "1:02:03"; exec("goto");
  g.value = "1:0x"; exec("goto");
  expect(jumpTo.mock.calls).toEqual([[3723]]);
  expect(g.select).toHaveBeenCalledTimes(1);
});

it("asks for the window at the head and plays from it", async () => {
  const el = await playFrom(100);
  expect(asked.map((a) => a.url), "and then for the one after it").toEqual(["/audio?comp=ep&c0=100&c1=160", "/audio?comp=ep&c0=160&c1=220"]);
  expect([comp(), PB.winC0, el.currentTime]).toEqual([true, 100, 0]);
});

it("a pause while the first window is loading cancels the play", async () => {
  transport.startAt(asComp(100)); await settled();
  expect([PB.going, page["#play"].innerHTML]).toEqual([{ on: "comp", sounding: false }, "&#10073;&#10073; pause"]);
  exec("play.toggle");
  asked.at(-1)!.answer(wav()); await settled();
  expect([PB.going, FakeAudio.made.some((a) => a.playing), asked.length]).toEqual([null, false, 1]);
});

it("the source panel started while the comp is loading plays alone, and the other way round", async () => {
  transport.startAt(asComp(100)); await settled();
  const compWin = asked.at(-1)!;
  transport.srcStartAt(asSeq(30)); await settled();
  asked.at(-1)!.answer(wav()); compWin.answer(wav()); await settled();
  expect([src(), FakeAudio.made.filter((a) => a.playing).length]).toEqual([true, 1]);
  transport.startAt(asComp(100)); await settled();
  asked.at(-1)!.answer(wav()); await settled();
  expect([comp(), FakeAudio.made.filter((a) => a.playing).length]).toEqual([true, 1]);
});

it("a first window that is refused leaves nothing on", async () => {
  transport.startAt(asComp(100)); await settled();
  asked.at(-1)!.answer(refusal()); await settled();
  expect([PB.going, failures]).toEqual([null, ["no such comp"]]);
});

it("windows dropped under a play that is loading: it carries on from its head on the new audio", async () => {
  transport.startAt(asComp(100)); await settled();
  const resume = transport.dropAudioWindows();
  asked.at(-1)!.answer(wav()); await settled();
  expect(PB.going).toBeNull();
  resume(); await settled();
  asked.at(-1)!.answer(wav()); await settled();
  expect([comp(), PB.winC0, asked.map((a) => a.url.slice(-14))], "and the one after it is on its way").toEqual([true, 100, ["&c0=100&c1=160", "&c0=100&c1=160", "&c0=160&c1=220"]]);
  resume();
  expect(comp(), "not while something is on").toBe(true);
});

it("a pause while the next window is loading stays paused", async () => {
  const el = await playFrom(100);
  el.currentTime = 59.9; frame(); await settled();
  expect(asked.at(-1)!.url).toBe("/audio?comp=ep&c0=160&c1=220");
  exec("play.toggle");
  asked.at(-1)!.answer(wav()); await settled();
  expect([comp(), el.playing]).toEqual([false, false]);
});

it("the next window waits for the one that is playing to run out, and the head goes on through the join", async () => {
  const el = await playFrom(100);
  el.currentTime = 59.9; frame(); await settled(); frame();
  expect(PB.headC).toBeCloseTo(159.9, 6);
  asked.at(-1)!.answer(wav()); await settled(); frame();
  expect([PB.headC, PB.winC0], "in, and not started over it").toEqual([asComp(159.9), 100]);
  el.runOut(); await settled(); frame();
  expect([PB.headC, PB.winC0]).toEqual([160, 160]);
});

it("a refused next window stops playback and says so", async () => {
  const el = await playFrom(100);
  el.currentTime = 59.9; frame(); await settled();
  asked.at(-1)!.answer(refusal()); await settled();
  expect(asked.map((a) => a.url), "one asked for ahead and refused is asked for again").toEqual(["/audio?comp=ep&c0=100&c1=160", "/audio?comp=ep&c0=160&c1=220", "/audio?comp=ep&c0=160&c1=220"]);
  asked.at(-1)!.answer(refusal()); await settled();
  expect([comp(), el.playing], "what is here plays to its end").toEqual([true, true]);
  el.runOut(); await settled();
  expect([comp(), el.playing, PB.winC0]).toEqual([false, false, 100]);
  expect(failures).toEqual(["no such comp"]);
});

it("the source panel: a pause while loading stays paused, and a refusal is not played", async () => {
  PB.srcFocus = true;
  transport.srcStartAt(asSeq(30)); await settled();
  asked.at(-1)!.answer(wav()); await settled();
  expect([asked.at(-1)!.url, src()]).toEqual(["/audition?comp=ep&s0=28&s1=88", true]);
  const el = FakeAudio.made.find((a) => a.playing)!;
  el.currentTime = 59.9; frame();
  exec("play.toggle");
  asked.at(-1)!.answer(wav()); await settled();
  expect([src(), el.playing, PB.srcWinS0]).toEqual([false, false, asSeq(28)]);
  transport.srcStartAt(asSeq(500));
  asked.at(-1)!.answer(refusal()); await settled();
  expect([src(), el.playing, failures]).toEqual([false, false, ["no such comp"]]);
});
