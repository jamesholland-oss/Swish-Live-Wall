'use strict';
const fs = require('fs');
const { execFile } = require('child_process');
function execFileText(command, args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout = '', stderr = '') => {
      resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr), error });
    });
  });
}

function normalizeOcrCandidate(value) {
  return String(value || '')
    .replace(/[|]/g, 'I')
    .replace(/[^A-Za-z.'’\- ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function likelyPlayerNameFromOcr(lines) {
  const blocked = new Set([
    'TOPPS', 'PANINI', 'PRIZM', 'CHROME', 'SELECT', 'OPTIC', 'ROOKIE', 'ROOKIE CARD',
    'BOWMAN', 'DONRUSS', 'FINEST', 'MOSAIC', 'NATIONAL TREASURES', 'IMMACULATE',
    'FLAWLESS', 'SPECTRA', 'REVOLUTION', 'ORIGINS', 'CERTIFIED', 'ABSOLUTE',
    'CONTENDERS', 'HOOPS', 'SCORE', 'UPPER DECK', 'FLEER', 'SKYBOX', 'LEAF',
    'AUTOGRAPH', 'SIGNATURE', 'REFRACTOR', 'INSERT', 'PARALLEL', 'CARD', 'SWISH',
    'SWISH BREAKS', 'PACK', 'BUY A', 'GET A',
    'LIVE', 'FOLLOW', 'SHOP', 'BUY', 'GET', 'WATCH', 'BREAKS', 'STREAM',
    'STREAMING', 'SOLD', 'SALE', 'DEAL', 'DEALS', 'HIT', 'HITS'
  ]);

  const raw = (Array.isArray(lines) ? lines : []).map((line) => ({
    frame: Number(line?.frame) || 0,
    text: normalizeOcrCandidate(line?.text),
    confidence: Math.max(0, Number(line?.confidence) || 0),
    area: Math.max(0, Number(line?.area) || 0),
    x: Number(line?.x),
    y: Number(line?.y)
  })).filter((line) => line.text);

  // Apple Vision often returns first and last names as separate stacked lines
  // (for example STEVE / NASH). Merge nearby 1-word lines in the same frame.
  const merged = [...raw];
  const byFrame = new Map();
  for (const line of raw) {
    if (!byFrame.has(line.frame)) byFrame.set(line.frame, []);
    byFrame.get(line.frame).push(line);
  }

  for (const frameLines of byFrame.values()) {
    for (let i = 0; i < frameLines.length; i += 1) {
      const a = frameLines[i];
      if (a.text.split(' ').length !== 1 || a.text.length < 2) continue;
      for (let j = i + 1; j < frameLines.length; j += 1) {
        const b = frameLines[j];
        if (b.text.split(' ').length !== 1 || b.text.length < 2) continue;
        if (![a.x, a.y, b.x, b.y].every(Number.isFinite)) continue;

        const horizontalGap = Math.abs(a.x - b.x);
        const verticalGap = Math.abs(a.y - b.y);
        if (horizontalGap > 0.12 || verticalGap > 0.12) continue;

        const top = a.y >= b.y ? a : b;
        const bottom = top === a ? b : a;
        merged.push({
          frame: a.frame,
          text: `${top.text} ${bottom.text}`,
          confidence: (a.confidence + b.confidence) / 2,
          area: a.area + b.area,
          x: (a.x + b.x) / 2,
          y: (a.y + b.y) / 2
        });
      }
    }
  }

  const maxFrame = raw.reduce((max, line) => Math.max(max, line.frame), 0);
  const grouped = new Map();
  for (const line of merged) {
    const text = line.text;
    if (!text || text.length < 4 || text.length > 40) continue;
    const upper = text.toUpperCase();
    if (blocked.has(upper)) continue;
    // Handles such as SWISHJAYB normalize into one word, so a word-boundary
    // SWISH filter is not enough. Never let Swish branding/social handles be
    // treated as a player candidate.
    if (upper.startsWith('SWISH')) continue;
    if (/\b(?:TOPPS|PANINI|PRIZM|CHROME|ROOKIE|AUTOGRAPH|REFRACTOR|BOWMAN|DONRUSS|SELECT|OPTIC|SWISH|PACK)\b/i.test(text)) continue;

    const words = text.split(' ').filter(Boolean);
    if (words.length < 1 || words.length > 4) continue;
    if (words.some((word) => word.length < 2)) continue;
    if (!words.every((word) => /^[A-Za-z.'’\-]+$/.test(word))) continue;

    // Vision sometimes reads only the surname on a card. Allow a strong,
    // repeated single word, but keep obvious overlay/UI words blocked.
    if (words.length === 1 && text.length < 4) continue;

    const key = upper.replace(/[.'’\-]/g, '').replace(/\s+/g, ' ').trim();
    if (!key) continue;

    const previous = grouped.get(key) || {
      text,
      frames: new Set(),
      confidence: 0,
      area: 0,
      centerBonus: 0,
      lowerHalfBonus: 0,
      recencyBonus: 0,
      latestFrame: 0,
      samples: 0
    };

    previous.frames.add(line.frame);
    previous.confidence += line.confidence;
    previous.area += line.area;
    previous.samples += 1;
    previous.latestFrame = Math.max(previous.latestFrame, line.frame);
    previous.recencyBonus += maxFrame > 0 ? line.frame / maxFrame : 1;

    if (Number.isFinite(line.x)) {
      // The held-up card is usually centered; signage/background text is often wider/off-center.
      previous.centerBonus += Math.max(0, 1 - Math.abs(0.5 - line.x) * 3);
    }
    if (Number.isFinite(line.y)) {
      // Player names on cards are commonly in the center/lower region of the card.
      previous.lowerHalfBonus += line.y < 0.62 ? 0.35 : 0;
    }

    grouped.set(key, previous);
  }

  const ranked = [...grouped.values()].map((candidate) => {
    const repeats = candidate.frames.size;
    const avgConfidence = candidate.confidence / Math.max(1, candidate.samples);
    const latestFrameRatio = maxFrame > 0 ? candidate.latestFrame / maxFrame : 1;
    const avgRecency = candidate.recencyBonus / Math.max(1, candidate.samples);

    // A real card is normally held in front of the card camera for several
    // consecutive samples. Measure that dwell time directly. This makes the
    // last card that is held on-camera dominate over older cards and one-frame
    // flashes while still giving a modest preference to later frames.
    const orderedFrames = [...candidate.frames].sort((a, b) => a - b);
    let longestRun = orderedFrames.length ? 1 : 0;
    let currentRun = orderedFrames.length ? 1 : 0;
    for (let i = 1; i < orderedFrames.length; i += 1) {
      if (orderedFrames[i] === orderedFrames[i - 1] + 1) currentRun += 1;
      else currentRun = 1;
      longestRun = Math.max(longestRun, currentRun);
    }

    const wordCount = candidate.text.split(' ').filter(Boolean).length;
    const fullNameBonus = wordCount >= 2 ? 1.5 : 0;

    const score =
      repeats * 7.0 +
      longestRun * 6.0 +
      avgConfidence * 2.2 +
      Math.min(candidate.area * 60, 3.5) +
      candidate.centerBonus * 0.9 +
      candidate.lowerHalfBonus +
      latestFrameRatio * 3.0 +
      avgRecency * 1.5 +
      fullNameBonus;

    return {
      ...candidate,
      repeats,
      longestRun,
      avgConfidence,
      latestFrameRatio,
      avgRecency,
      score
    };
  }).sort((a, b) => b.score - a.score);

  const best = ranked[0];
  const debugFor = (candidate, reason) => ({
    selectedCandidate: candidate?.text || '',
    selectedRepeats: candidate?.repeats || 0,
    selectedLongestRun: candidate?.longestRun || 0,
    selectedAvgConfidence: candidate?.avgConfidence || 0,
    selectedScore: candidate?.score || 0,
    selectedLatestFrameRatio: candidate?.latestFrameRatio || 0,
    reason
  });

  if (!best) {
    return {
      status: 'needs_review',
      player: '',
      confidence: 0,
      source: 'apple-vision-ocr',
      debug: debugFor(null, 'no-valid-candidates')
    };
  }

  const confidence = Math.max(0, Math.min(1,
    (best.repeats >= 2 ? 0.74 : 0.56) +
    Math.min(best.avgConfidence, 1) * 0.16 +
    Math.min(best.area * 10, 0.1)
  ));

  // A single-frame result can still be accepted when the text itself is very
  // clear, but single-word names need repetition unless Vision is extremely sure.
  const bestWords = best.text.split(' ').filter(Boolean);
  if (best.repeats < 2 && (confidence < 0.68 || best.avgConfidence < 0.72)) {
    return {
      status: 'needs_review',
      player: '',
      confidence,
      source: 'apple-vision-ocr',
      debug: debugFor(best, 'single-frame-confidence-too-low')
    };
  }
  if (bestWords.length === 1 && best.repeats < 2 && best.avgConfidence < 0.90) {
    return {
      status: 'needs_review',
      player: '',
      confidence,
      source: 'apple-vision-ocr',
      debug: debugFor(best, 'single-word-needs-repeat-or-very-high-confidence')
    };
  }

  const player = best.text
    .split(' ')
    .map((word) => word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : word)
    .join(' ')
    .replace(/\bMc([a-z])/g, (_m, c) => `Mc${c.toUpperCase()}`);

  return {
    status: 'matched',
    player,
    confidence,
    source: 'apple-vision-ocr',
    debug: debugFor(best, 'matched')
  };
}

async function extractClipPlayer(videoPath, helperPath, lowPriority = false) {
  if (process.platform !== 'darwin' || !videoPath || !fs.existsSync(videoPath)) {
    return {
      status: 'unavailable',
      player: '',
      confidence: 0,
      source: 'apple-vision-ocr',
      diagnostics: {
        stage: 'preflight',
        framesAttempted: 0,
        framesCaptured: 0,
        ocrLineCount: 0,
        topText: [],
        error: process.platform !== 'darwin' ? 'Apple Vision OCR requires macOS.' : 'Replay file was unavailable.'
      }
    };
  }

  if (!fs.existsSync(helperPath)) {
    return {
      status: 'unavailable',
      player: '',
      confidence: 0,
      source: 'apple-vision-ocr',
      error: 'Vision OCR helper is unavailable.',
      diagnostics: {
        stage: 'helper',
        framesAttempted: 0,
        framesCaptured: 0,
        ocrLineCount: 0,
        topText: [],
        error: 'Vision OCR helper is unavailable.'
      }
    };
  }

  const result = lowPriority ? await execFileText('/usr/bin/nice',['-n','15',helperPath,videoPath],45000) : await execFileText(helperPath,[videoPath],45000);
  if (!result.ok) {
    const error = (result.stderr || result.error?.message || 'Native AVFoundation OCR failed.').slice(0, 300);
    return {
      status: 'error',
      player: '',
      confidence: 0,
      source: 'apple-vision-ocr',
      error,
      diagnostics: {
        stage: 'native-avfoundation',
        framesAttempted: 12,
        framesCaptured: 0,
        ocrLineCount: 0,
        topText: [],
        error
      }
    };
  }

  let payload = null;
  let parseError = '';
  try {
    payload = JSON.parse(result.stdout || '{}');
  } catch (err) {
    parseError = `Unable to parse native OCR output: ${err.message}`;
  }

  const lines = Array.isArray(payload?.lines) ? payload.lines : [];
  const framesAttempted = Math.max(0, Number(payload?.framesAttempted) || 0);
  const framesCaptured = Math.max(0, Number(payload?.framesCaptured) || 0);
  const helperErrors = Array.isArray(payload?.errors)
    ? payload.errors.map((value) => String(value)).filter(Boolean)
    : [];

  const topText = [...lines]
    .map((line) => ({
      text: normalizeOcrCandidate(line?.text),
      confidence: Math.max(0, Number(line?.confidence) || 0),
      area: Math.max(0, Number(line?.area) || 0)
    }))
    .filter((line) => line.text)
    .sort((a, b) => (b.confidence * (1 + b.area * 20)) - (a.confidence * (1 + a.area * 20)))
    .map((line) => line.text)
    .filter((text, index, all) => all.findIndex((value) => value.toUpperCase() === text.toUpperCase()) === index)
    .slice(0, 12);

  const recognition = likelyPlayerNameFromOcr(lines);
  const decision = recognition?.debug && typeof recognition.debug === 'object' ? recognition.debug : {};
  const { debug: _debug, ...recognitionResult } = recognition;
  const diagnosticError = [parseError, ...helperErrors].filter(Boolean).join(' | ').slice(0, 300);

  return {
    ...recognitionResult,
    diagnostics: {
      stage: parseError ? 'native-parse' : (framesCaptured > 0 ? 'complete-native' : 'native-avfoundation'),
      framesAttempted,
      framesCaptured,
      ocrLineCount: lines.length,
      topText,
      selectedCandidate: String(decision.selectedCandidate || '').slice(0, 120),
      selectedRepeats: Math.max(0, Number(decision.selectedRepeats) || 0),
      selectedLongestRun: Math.max(0, Number(decision.selectedLongestRun) || 0),
      selectedAvgConfidence: Math.max(0, Math.min(1, Number(decision.selectedAvgConfidence) || 0)),
      selectedScore: Math.max(0, Number(decision.selectedScore) || 0),
      selectedLatestFrameRatio: Math.max(0, Math.min(1, Number(decision.selectedLatestFrameRatio) || 0)),
      decisionReason: String(decision.reason || '').slice(0, 120),
      error: diagnosticError
    }
  };
}


module.exports = { extractClipPlayer, likelyPlayerNameFromOcr };
