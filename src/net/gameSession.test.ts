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

function createFivePlayerGame() {
  let state = createLobbyState('TEST', 'p1', 'Alice');
  for (const [id, name] of [
    ['p2', 'Bob'],
    ['p3', 'Cara'],
    ['p4', 'Dan'],
    ['p5', 'Eve'],
  ] as const) {
    state = addOrReconnectPlayer(state, id, name).state;
  }
  return startGame(state);
}

describe('gameSession pending-action view matching helpers', () => {
  it('keeps ritual_submit pending when another player submits, and resolves once self submits', () => {
    const started = createFivePlayerGame();
    const ritualState = startCultRitualManual(started, 'conversion');
    const p2Before = projectPlayerView(ritualState, 'p2');
    const sigBefore = getPhaseSignature(p2Before);

    // Another player (p3) submits first -> p2 still has hasSubmitted === false
    const afterP3 = submitRitualAction(ritualState, 'p3', {});
    const p2Mid = projectPlayerView(afterP3, 'p2');
    expect(isActionSatisfiedByView('ritual_submit', sigBefore, p2Mid)).toBe(false);

    // Now p2 submits -> p2 view reflects hasSubmitted === true
    const afterP2 = submitRitualAction(afterP3, 'p2', {});
    const p2Done = projectPlayerView(afterP2, 'p2');
    expect(isActionSatisfiedByView('ritual_submit', sigBefore, p2Done)).toBe(true);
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
