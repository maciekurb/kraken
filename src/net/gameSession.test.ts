import { describe, expect, it } from 'vitest';
import {
  addOrReconnectPlayer,
  createLobbyState,
  projectPlayerView,
  selectCabinSearchTarget,
  startCabinSearch,
  startCultRitualManual,
  startGame,
  submitRitualAction,
} from '../engine/gameEngine';
import { getPhaseSignature, isActionSatisfiedByView } from './gameSession';

function makeRng(seed = 42): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createFivePlayerGame(seed = 42) {
  let state = createLobbyState('TEST', 'p1', 'Alice');
  for (const [id, name] of [
    ['p2', 'Bob'],
    ['p3', 'Cara'],
    ['p4', 'Dan'],
    ['p5', 'Eve'],
  ] as const) {
    state = addOrReconnectPlayer(state, id, name).state;
  }
  return startGame(state, makeRng(seed), 1000);
}

describe('gameSession pending-action view matching helpers', () => {
  it('keeps ritual_submit pending when another player submits, and resolves once self submits', () => {
    const started = createFivePlayerGame();
    const ritualState = startCultRitualManual(started, 'conversion');
    const nonLeaders = started.players.filter((p) => p.currentFaction !== 'cult_leader');
    const self = nonLeaders[0]!;
    const other = nonLeaders[1]!;

    const selfBefore = projectPlayerView(ritualState, self.id);
    const sigBefore = getPhaseSignature(selfBefore);

    // Another player submits first -> self still has hasSubmitted === false
    const afterOther = submitRitualAction(ritualState, other.id, {});
    expect(
      afterOther.activePhase?.type === 'cult_ritual' &&
        afterOther.activePhase.submittedPlayerIds.includes(other.id)
    ).toBe(true);
    const selfMid = projectPlayerView(afterOther, self.id);
    expect(isActionSatisfiedByView('ritual_submit', sigBefore, selfMid)).toBe(false);

    // Now self submits -> self view reflects hasSubmitted === true
    const afterSelf = submitRitualAction(afterOther, self.id, {});
    const selfDone = projectPlayerView(afterSelf, self.id);
    expect(isActionSatisfiedByView('ritual_submit', sigBefore, selfDone)).toBe(true);
  });

  it('resolves ritual_submit for the Cult Leader once a valid conversion target is submitted', () => {
    const started = createFivePlayerGame();
    const ritualState = startCultRitualManual(started, 'conversion');
    const cultLeader = started.players.find((p) => p.currentFaction === 'cult_leader')!;
    const target = started.players.find((p) => p.id !== cultLeader.id)!;

    const leaderBefore = projectPlayerView(ritualState, cultLeader.id);
    const sigBefore = getPhaseSignature(leaderBefore);

    // Missing conversionTargetId is rejected by the engine -> still pending
    const rejected = submitRitualAction(ritualState, cultLeader.id, {});
    expect(
      isActionSatisfiedByView('ritual_submit', sigBefore, projectPlayerView(rejected, cultLeader.id))
    ).toBe(false);

    // Valid conversionTargetId is accepted -> resolved
    const accepted = submitRitualAction(ritualState, cultLeader.id, {
      convertedTargetId: target.id,
    });
    expect(
      isActionSatisfiedByView('ritual_submit', sigBefore, projectPlayerView(accepted, cultLeader.id))
    ).toBe(true);
  });

  it('resolves map actions only when the phase signature advances', () => {
    const started = createFivePlayerGame();
    const cabinState = startCabinSearch(started, 'p2');
    const p2Before = projectPlayerView(cabinState, 'p2');
    const sigBefore = getPhaseSignature(p2Before);

    // Unchanged phase does NOT satisfy the pending action
    expect(isActionSatisfiedByView('cabin_search_select_target', sigBefore, p2Before)).toBe(false);

    // Selecting target moves step select_target -> reveal
    const revealedState = selectCabinSearchTarget(cabinState, 'p3');
    const p2After = projectPlayerView(revealedState, 'p2');
    expect(isActionSatisfiedByView('cabin_search_select_target', sigBefore, p2After)).toBe(true);
  });
});
