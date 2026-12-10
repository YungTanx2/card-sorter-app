import { prewarmEmbeddings, scoreEitherWayUp } from './embeddings';
import { getSettings } from './settings';
import { straightenCard } from './straighten';
import { prewarmTemplates, scoreTemplates } from './template';
import { AppSettings, CandidateCard, EmbeddingMatch } from './types';

/**
 * The one place a capture is turned into a ranked candidate list, for every caller: the price
 * sorter (session.ts), Set Builder (goals.ts) and the labelling view (server.ts). Which recognizer
 * runs is a per-game setting (`recognizer`), and each one comes with ITS OWN gate.
 *
 * The pairing is the point of this module. CLIP returns cosine similarities (a correct Lorcana
 * match ~0.85, minScore 0.65); the template recognizer returns Pearson correlations (a correct
 * Zeta match 0.36-0.8, minScore 0.30). Thresholds from one scale applied to the other would either
 * accept almost nothing or almost anything, silently — so callers never pick thresholds
 * themselves; they take the gate that came back with the scores.
 */

export interface Gate { minScore: number; minGap: number; minCardScore: number }

export interface Ranking {
  scored: EmbeddingMatch[];
  flipped: boolean;
  recognizer: AppSettings['recognizer'];
  gate: Gate;
}

/**
 * The thresholds for a game's recognizer.
 *
 * CLIP keeps the existing behaviour exactly: a price run's own minScore/minGap (chosen on its setup
 * screen) when given, the game's settings otherwise, and the shared not-a-card floor. The template
 * recognizer ignores a run's own values: the setup screen's numbers are on CLIP's scale (and an
 * old cached page could still send them), and 0.65 on the template scale would reject nearly every
 * correct match.
 */
export function gateFor(settings: AppSettings, runGate?: { minScore: number; minGap: number }): Gate {
  if (settings.recognizer === 'template') {
    return { minScore: settings.templateMinScore, minGap: settings.templateMinGap, minCardScore: settings.templateMinScore };
  }
  return {
    minScore: runGate?.minScore ?? settings.minScore,
    minGap: runGate?.minGap ?? settings.minGap,
    minCardScore: settings.minCardScore,
  };
}

/** Ranks a capture with the game's recognizer. Never touches the network: see prewarmRecognition. */
export async function rankCapture(
  capture: Buffer, candidates: CandidateCard[], gameId: number,
  runGate?: { minScore: number; minGap: number },
): Promise<Ranking> {
  const settings = getSettings(gameId);
  const gate = gateFor(settings, runGate);
  if (settings.recognizer === 'template') {
    // No straightening: the search over placement and size absorbs landing drift, and
    // straighten.ts's card mask (darker than the platform) fails on cream cards anyway.
    const { scored, flipped } = await scoreTemplates(capture, candidates);
    return { scored, flipped, recognizer: 'template', gate };
  }
  const input = settings.straightenEnabled ? (await straightenCard(capture)).image : capture;
  const { scored, flipped } = await scoreEitherWayUp(input, candidates);
  return { scored, flipped, recognizer: 'clip', gate };
}

/**
 * Everything a run needs cached before its first card. Embeddings are always built (the labelling
 * view and a later switch back to CLIP both want them); templates only for a game that uses them.
 * Both are cache-aside, so a set that is already warm costs one indexed read per card.
 */
export async function prewarmRecognition(candidates: CandidateCard[], gameId: number): Promise<void> {
  await prewarmEmbeddings(candidates);
  if (getSettings(gameId).recognizer === 'template') await prewarmTemplates(candidates);
}
