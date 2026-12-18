/* Tiny Web Audio engine: synth voices for piano, drum kit, click metronome.
   Exposed on window.MusicAudio. Honors window.__SOUND_ON (set by Tweaks). */

(function () {
  let ctx = null;
  let masterGain = null;
  let convolver = null;

  function ensure() {
    if (ctx) return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    masterGain = ctx.createGain();
    masterGain.gain.value = 0.55;
    // Warm concert-hall stereo reverb IR for grand piano resonance
    convolver = ctx.createConvolver();
    const ir = ctx.createBuffer(2, Math.floor(ctx.sampleRate * 1.45), ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const data = ir.getChannelData(c);
      for (let i = 0; i < data.length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / data.length, 2.6);
      }
    }
    convolver.buffer = ir;
    const wet = ctx.createGain(); wet.gain.value = 0.22;
    convolver.connect(wet).connect(masterGain);
    masterGain.connect(ctx.destination);
    return ctx;
  }

  function resume() {
    const c = ensure();
    if (c && c.state === "suspended") {
      // Fire-and-forget; some browsers return a Promise we can ignore.
      const p = c.resume();
      if (p && typeof p.then === "function") p.catch(() => {});
    }
    return c;
  }

  // Run `fn(ctx)` once the AudioContext is actually running. If it's still
  // suspending (the very first user gesture often races with the first
  // playPiano call), we wait for resume() to settle before scheduling, so
  // oscillator events don't get queued against a frozen clock and dropped.
  function ifReady(fn) {
    const c = resume();
    if (!c) return Promise.resolve(false);
    if (c.state === "running") {
      fn(c);
      return Promise.resolve(true);
    }
    const p = c.resume();
    if (p && typeof p.then === "function") {
      return p.then(() => {
        if (c.state !== "running") return false;
        fn(c);
        return true;
      }).catch(() => false);
    } else {
      // very old browsers: best-effort
      return new Promise((resolve) => {
        setTimeout(() => {
          if (c.state !== "running") {
            resolve(false);
            return;
          }
          fn(c);
          resolve(true);
        }, 30);
      });
    }
  }

  // Browsers won't let an AudioContext make sound until it's created or
  // resumed inside a user gesture. Wire a one-shot listener on first
  // pointer/key/touch so the context is "warm" by the time the user clicks
  // a piano key or hits Play. Without this the first note is often silent
  // (especially on Safari + iOS).
  function installGestureUnlock() {
    if (typeof window === "undefined") return;
    const events = ["pointerdown", "touchstart", "keydown", "click"];
    const unlock = () => {
      try { const c = resume(); if (c) decodeSamples(c); } catch {}
      events.forEach(ev => window.removeEventListener(ev, unlock, true));
    };
    events.forEach(ev => window.addEventListener(ev, unlock, true));
  }
  installGestureUnlock();

  const ok = () => window.__SOUND_ON !== false;

  // Note name → midi number. e.g. C4 = 60
  function midiFromName(name) {
    const m = /^([A-G])([#b]?)(-?\d)$/.exec(name);
    if (!m) return null;
    const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1]];
    const acc = m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0;
    const oct = parseInt(m[3], 10);
    return 12 * (oct + 1) + base + acc;
  }
  function hzFromMidi(m) { return 440 * Math.pow(2, (m - 69) / 12); }
  function hzFromName(n) {
    const m = midiFromName(n);
    return m == null ? null : hzFromMidi(m);
  }

  // Grand piano: Salamander Grand Piano samples (Alexander Holm, CC-BY 3.0),
  // one recording every minor third from A1 to C7, pitch-shifted to the
  // nearest note. Files are fetched at load; decoding waits for the
  // AudioContext. Until a sample is ready we fall back to the synth voice.
  const SAMPLE_BASE = "assets/piano-samples/";
  const SAMPLE_FILES = ["A1"];
  for (let o = 2; o <= 6; o++) ["C", "Ds", "Fs", "A"].forEach(n => SAMPLE_FILES.push(n + o));
  SAMPLE_FILES.push("C7");
  const sampleRaw = {};      // midi -> Promise<ArrayBuffer>
  const sampleBuf = {};      // midi -> AudioBuffer
  let decodeStarted = false;

  function fileMidi(f) { return midiFromName(f.replace("s", "#")); }
  function preloadSamples() {
    if (typeof fetch !== "function") return;
    SAMPLE_FILES.forEach(f => {
      sampleRaw[fileMidi(f)] = fetch(SAMPLE_BASE + f + ".mp3")
        .then(r => (r.ok ? r.arrayBuffer() : null))
        .catch(() => null);
    });
  }
  function decodeSamples(c) {
    if (decodeStarted) return;
    decodeStarted = true;
    Object.keys(sampleRaw).forEach(m => {
      sampleRaw[m].then(ab => {
        if (!ab) return;
        // Safari's old decodeAudioData is callback-only
        return new Promise((res, rej) => c.decodeAudioData(ab, res, rej))
          .then(buf => { sampleBuf[m] = buf; });
      }).catch(() => {});
    });
  }
  // A shared link can open directly on the player, before the first gesture.
  // Decode silently so the first chord uses the same piano as the rest.
  function preparePiano() {
    if (decodeStarted) return;
    const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Offline) return;
    try { decodeSamples(new Offline(1, 1, 44100)); } catch { /* retry on gesture */ }
  }
  function nearestSample(midi) {
    let best = null;
    for (const m in sampleBuf) {
      if (best === null || Math.abs(m - midi) < Math.abs(best - midi)) best = +m;
    }
    return best;
  }

  // `delay` (seconds, optional) books the note that far ahead on the audio clock.
  function playPiano(name, dur = 0.9, velocity = 0.8, delay = 0, expressive = false) {
    if (!ok()) return;
    const midi = midiFromName(name); if (midi == null) return;
    ifReady((c) => {
      decodeSamples(c);
      const sm = nearestSample(midi);
      // a few notes above the top recording (C7) are pitched up from it rather than swapped for the synth voice
      if (sm === null || Math.abs(sm - midi) > (expressive ? 6 : 4)) { synthPiano(c, name, expressive.live ? 0.45 : dur, velocity, delay); return; }
      const t = c.currentTime + (delay > 0 ? delay : 0);
      const src = c.createBufferSource();
      src.buffer = sampleBuf[sm];
      src.playbackRate.value = Math.pow(2, (midi - sm) / 12);
      const g = c.createGain();
      const peak = 2.2 * velocity;   // recordings peak ~0.25; match the synth level
      // Let the note ring for its written/pedaled length, then damp smoothly like a felt damper.
      const hold = Math.max(dur, expressive ? 0.045 : 0.35);
      const tail = expressive ? 0.28 + 0.24 * velocity : 0.68;
      const damp = end => {
        g.gain.setValueAtTime(peak, end);
        g.gain.exponentialRampToValueAtTime(0.0001, end + tail);
        src.stop(end + tail + 0.04);
      };
      g.gain.setValueAtTime(peak, t);
      if (expressive && velocity < 0.74) {
        // Ease the upper partials of quiet strikes without dulling the fundamental.
        const warmth = c.createBiquadFilter();
        warmth.type = "highshelf";
        warmth.frequency.value = Math.max(1400, hzFromMidi(midi) * 1.45);
        warmth.gain.value = -12 * (0.74 - velocity);
        src.connect(warmth).connect(g);
      } else src.connect(g);
      g.connect(masterGain);
      g.connect(convolver);
      src.start(t);
      damp(t + hold);
      if (expressive.live) {
        expressive.release = () => {
          const end = Math.max(t + 0.085, c.currentTime);
          if (end >= t + hold) return;
          g.gain.cancelScheduledValues(end);
          damp(end);
        };
        if (expressive.released) expressive.release();
      }
    });
  }

  // simple piano-ish voice: 2 detuned saws + filter env + amp env
  function synthPiano(c, name, dur, velocity, delay) {
    const f = hzFromName(name); if (!f) return;
    const t = c.currentTime + (delay > 0 ? delay : 0);

    const osc1 = c.createOscillator(); osc1.type = "triangle"; osc1.frequency.value = f;
    const osc2 = c.createOscillator(); osc2.type = "sine";     osc2.frequency.value = f * 2;
    const osc3 = c.createOscillator(); osc3.type = "sine";     osc3.frequency.value = f;

    const filter = c.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(2800, t);
    filter.frequency.exponentialRampToValueAtTime(900, t + dur);
    filter.Q.value = 1.2;

    const g = c.createGain();
    const peak = 0.32 * velocity;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    const mix = c.createGain();
    mix.gain.value = 1;
    osc1.connect(mix); osc2.connect(mix); osc3.connect(mix);
    mix.connect(filter).connect(g);
    g.connect(masterGain);
    g.connect(convolver);

    osc1.start(t); osc2.start(t); osc3.start(t);
    osc1.stop(t + dur + 0.05);
    osc2.stop(t + dur + 0.05);
    osc3.stop(t + dur + 0.05);
  }

  // Pluck voice used by the guitar learning tools. The Hz variant lets the
  // virtual tuner demonstrate notes that are slightly flat or sharp.
  function playPluckHz(f, dur = 1.2, velocity = 0.75) {
    if (!ok()) return Promise.resolve(false);
    if (!Number.isFinite(f) || f <= 0) return Promise.resolve(false);
    return ifReady((c) => {
      const t = c.currentTime;
      const osc = c.createOscillator(); osc.type = "sawtooth"; osc.frequency.value = f;
      const filter = c.createBiquadFilter(); filter.type = "lowpass";
      filter.frequency.setValueAtTime(3500, t);
      filter.frequency.exponentialRampToValueAtTime(500, t + dur);
      const g = c.createGain();
      const peak = 0.18 * velocity;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peak, t + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(filter).connect(g).connect(masterGain);
      g.connect(convolver);
      osc.start(t); osc.stop(t + dur + 0.05);
    });
  }

  function playPluck(name, dur = 1.2, velocity = 0.75) {
    const f = hzFromName(name); if (!f) return;
    return playPluckHz(f, dur, velocity);
  }

  // Browser-generated acoustic-guitar-style voice. This uses a compact
  // Karplus-Strong physical model (noise exciting a damped virtual string),
  // so it needs no downloaded samples or proprietary recordings.
  function playAcousticHz(f, dur = 1.7, velocity = 0.78) {
    if (!ok()) return Promise.resolve(false);
    if (!Number.isFinite(f) || f <= 0) return Promise.resolve(false);
    return ifReady((c) => {
      const t = c.currentTime;
      const length = Math.max(1, Math.floor(c.sampleRate * (dur + 0.12)));
      const delay = Math.max(2, Math.round(c.sampleRate / f));
      const buffer = c.createBuffer(1, length, c.sampleRate);
      const data = buffer.getChannelData(0);

      for (let i = 0; i < Math.min(delay, length); i++) {
        const pickPosition = Math.sin(Math.PI * i / delay);
        data[i] = (Math.random() * 2 - 1) * (0.65 + 0.35 * pickPosition);
      }
      for (let i = delay; i < length; i++) {
        const previous = data[i - delay];
        const neighbour = data[Math.max(0, i - delay - 1)];
        data[i] = (previous + neighbour) * 0.4982;
      }

      const source = c.createBufferSource();
      source.buffer = buffer;
      const highpass = c.createBiquadFilter();
      highpass.type = "highpass";
      highpass.frequency.value = 58;
      const body = c.createBiquadFilter();
      body.type = "peaking";
      body.frequency.value = 210;
      body.Q.value = 1.1;
      body.gain.value = 3.5;
      const tone = c.createBiquadFilter();
      tone.type = "lowpass";
      tone.frequency.setValueAtTime(5200, t);
      tone.frequency.exponentialRampToValueAtTime(1900, t + Math.min(dur, 1.1));
      const g = c.createGain();
      const peak = 0.3 * velocity;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peak, t + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);

      source.connect(highpass).connect(body).connect(tone).connect(g);
      g.connect(masterGain);
      g.connect(convolver);
      source.start(t);
      source.stop(t + dur + 0.08);
    });
  }

  function playAcoustic(name, dur = 1.7, velocity = 0.78) {
    const f = hzFromName(name); if (!f) return;
    return playAcousticHz(f, dur, velocity);
  }

  function playChord(notes, dur = 1.5, velocity = 0.7) {
    notes.forEach((n, i) => setTimeout(() => playPluck(n, dur, velocity), i * 25));
  }

  // drums
  function playKick() {
    if (!ok()) return;
    ifReady((c) => {
      const t = c.currentTime;
      const osc = c.createOscillator(); osc.type = "sine";
      osc.frequency.setValueAtTime(140, t);
      osc.frequency.exponentialRampToValueAtTime(40, t + 0.18);
      const g = c.createGain();
      g.gain.setValueAtTime(0.9, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      osc.connect(g).connect(masterGain);
      osc.start(t); osc.stop(t + 0.4);
    });
  }
  function noiseBuf(c, dur) {
    const b = c.createBuffer(1, c.sampleRate * dur, c.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return b;
  }
  function playSnare() {
    if (!ok()) return;
    ifReady((c) => {
      const t = c.currentTime;
      const src = c.createBufferSource(); src.buffer = noiseBuf(c, 0.25);
      const f = c.createBiquadFilter(); f.type = "highpass"; f.frequency.value = 1200;
      const g = c.createGain();
      g.gain.setValueAtTime(0.6, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
      src.connect(f).connect(g).connect(masterGain);
      const osc = c.createOscillator(); osc.type = "triangle"; osc.frequency.value = 180;
      const og = c.createGain();
      og.gain.setValueAtTime(0.35, t);
      og.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
      osc.connect(og).connect(masterGain);
      src.start(t); osc.start(t); osc.stop(t + 0.2);
    });
  }
  function playHat(open = false) {
    if (!ok()) return;
    ifReady((c) => {
      const t = c.currentTime;
      const dur = open ? 0.35 : 0.06;
      const src = c.createBufferSource(); src.buffer = noiseBuf(c, dur + 0.05);
      const f = c.createBiquadFilter(); f.type = "highpass"; f.frequency.value = 6500;
      const g = c.createGain();
      g.gain.setValueAtTime(0.35, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      src.connect(f).connect(g).connect(masterGain);
      src.start(t);
    });
  }
  function playClap() {
    if (!ok()) return;
    ifReady((c) => {
      const t = c.currentTime;
      [0, 0.012, 0.024, 0.04].forEach((d, i) => {
        const src = c.createBufferSource(); src.buffer = noiseBuf(c, 0.08);
        const f = c.createBiquadFilter(); f.type = "bandpass"; f.frequency.value = 1500; f.Q.value = 1.4;
        const g = c.createGain();
        g.gain.setValueAtTime(i === 3 ? 0.5 : 0.3, t + d);
        g.gain.exponentialRampToValueAtTime(0.001, t + d + 0.08);
        src.connect(f).connect(g).connect(masterGain);
        src.start(t + d);
      });
    });
  }
  function playTom(pitch = 220) {
    if (!ok()) return;
    ifReady((c) => {
      const t = c.currentTime;
      const osc = c.createOscillator(); osc.type = "sine";
      osc.frequency.setValueAtTime(pitch, t);
      osc.frequency.exponentialRampToValueAtTime(pitch * 0.5, t + 0.3);
      const g = c.createGain();
      g.gain.setValueAtTime(0.7, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      osc.connect(g).connect(masterGain);
      osc.start(t); osc.stop(t + 0.4);
    });
  }
  function playCrash() {
    if (!ok()) return;
    ifReady((c) => {
      const t = c.currentTime;
      const src = c.createBufferSource(); src.buffer = noiseBuf(c, 1.4);
      const f = c.createBiquadFilter(); f.type = "highpass"; f.frequency.value = 4500;
      const g = c.createGain();
      g.gain.setValueAtTime(0.45, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 1.4);
      src.connect(f).connect(g).connect(masterGain);
      src.start(t);
    });
  }

  // pleasant UI ding
  function ding(success = true) {
    if (!ok()) return;
    ifReady((c) => {
      const notes = success ? [660, 880, 1320] : [330, 220];
      notes.forEach((f, i) => {
        const t = c.currentTime + i * 0.07;
        const o = c.createOscillator(); o.type = "sine"; o.frequency.value = f;
        const g = c.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.2, t + 0.005);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
        o.connect(g).connect(masterGain);
        o.start(t); o.stop(t + 0.25);
      });
    });
  }

  function click(accent = false) {
    if (!ok()) return;
    ifReady((c) => {
      const t = c.currentTime;
      const o = c.createOscillator(); o.type = "square"; o.frequency.value = accent ? 1500 : 900;
      const g = c.createGain();
      g.gain.setValueAtTime(0.2, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
      o.connect(g).connect(masterGain);
      o.start(t); o.stop(t + 0.05);
    });
  }

  preloadSamples();

  window.MusicAudio = {
    resume, preparePiano, playPiano, playPluck, playPluckHz, playAcoustic, playAcousticHz, playChord,
    playKick, playSnare, playHat, playClap, playTom, playCrash,
    ding, click, hzFromName, midiFromName,
    // Used by Falling Notes: share the page's AudioContext and (for the
    // ?testsource=synth self-test) listen to the page's own output.
    getContext: () => ensure(),
    tap: (node) => { ensure(); masterGain.connect(node); },
  };
})();
