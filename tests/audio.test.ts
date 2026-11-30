import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachBattleAudioSubscriber,
  audioManager,
  BackgroundMusicManager,
  dispatchAudioForEvents,
  mapGameEventToSound,
  WebAudioManager,
  type AudioContextLike,
  type AudioParamLike,
  type SoundEffectType,
} from '../src/engine/audio';
import { appendGameEvents, type GameEvent } from '../src/engine/gameEvents';
import { declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { executeDrawPhase } from '../src/engine/turnEngine';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

function makeAudioParam(initial = 0): AudioParamLike & { calls: Array<[string, number, number]> } {
  const calls: Array<[string, number, number]> = [];
  return {
    value: initial,
    calls,
    setValueAtTime(v: number, t: number) {
      this.value = v;
      calls.push(['set', v, t]);
    },
    exponentialRampToValueAtTime(v: number, t: number) {
      this.value = v;
      calls.push(['exp', v, t]);
    },
  };
}

function createMockAudioContext(state: AudioContextState = 'running') {
  const oscillators: Array<{ type: OscillatorType; startTimes: number[]; stopTimes: number[]; frequency: ReturnType<typeof makeAudioParam> }> = [];
  const gains: Array<{ gain: ReturnType<typeof makeAudioParam> }> = [];
  const noiseSources: Array<{ startTimes: number[]; stopTimes: number[] }> = [];
  const resumeSpy = vi.fn(async () => {
    ctx.state = 'running';
  });
  const closeSpy = vi.fn(async () => {
    ctx.state = 'closed';
  });

  const ctx: AudioContextLike & { state: string } = {
    currentTime: 10,
    state,
    sampleRate: 44100,
    destination: { connect: vi.fn() },
    resume: resumeSpy,
    close: closeSpy,
    createOscillator() {
      const osc = {
        type: 'sine' as OscillatorType,
        frequency: makeAudioParam(440),
        startTimes: [] as number[],
        stopTimes: [] as number[],
        connect: vi.fn(),
        start(when = 0) {
          this.startTimes.push(when);
        },
        stop(when = 0) {
          this.stopTimes.push(when);
        },
      };
      oscillators.push(osc);
      return osc;
    },
    createGain() {
      const gainNode = {
        gain: makeAudioParam(1),
        connect: vi.fn(),
      };
      gains.push(gainNode);
      return gainNode;
    },
    createBiquadFilter() {
      return {
        type: 'bandpass' as BiquadFilterType,
        frequency: makeAudioParam(1000),
        connect: vi.fn(),
      };
    },
    createBuffer(_channels: number, length: number) {
      const arr = new Float32Array(length);
      return { getChannelData: () => arr };
    },
    createBufferSource() {
      const src = {
        buffer: null,
        startTimes: [] as number[],
        stopTimes: [] as number[],
        connect: vi.fn(),
        start(when = 0) {
          this.startTimes.push(when);
        },
        stop(when = 0) {
          this.stopTimes.push(when);
        },
      };
      noiseSources.push(src);
      return src;
    },
  };

  return { ctx, oscillators, gains, noiseSources, resumeSpy, closeSpy };
}

function makeCard(id: string, overrides: Partial<Card> = {}): CardInstance {
  const ownerId = id.startsWith('p2') ? 'p2' : 'p1';
  return {
    instanceId: id,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    card: {
      printId: id,
      name: overrides.name ?? id,
      type: overrides.type ?? 'Avatar',
      subtype: overrides.subtype ?? null,
      soi: 1,
      cost: overrides.cost ?? 0,
      gem: overrides.gem ?? 0,
      gemColor: overrides.gemColor ?? 'แดง',
      power: overrides.power ?? 0,
      symbol: overrides.symbol ?? null,
      color: overrides.color ?? 'แดง',
      rarity: overrides.rarity ?? 'C',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      mainEffect: overrides.mainEffect ?? '',
      imageUrl: 'https://cdn.bottcg.com/cards/test.png',
    },
  };
}

function makePlayer(id: string, name: string, seat: number, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name,
    seat,
    deck: [makeCard(`${id}-d1`, { type: 'Magic' }), makeCard(`${id}-d2`, { type: 'Magic' })],
    hand: [],
    lifeDeck: [{ ...makeCard(`${id}-l1`, { type: 'Life' }), isFaceUp: false }],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    ...partial,
  };
}

function makeBattleState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'audio-test-match',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'BATTLE',
    turnNumber: 2,
    roundNumber: 1,
    landMagicZone: null,
    players: {
      p1: makePlayer('p1', 'Player 1', 0),
      p2: makePlayer('p2', 'Player 2', 1),
    },
    eventLog: [],
    ...overrides,
  };
}

describe('WebAudioManager & Battle Event Audio Dispatch', () => {
  afterEach(() => {
    audioManager.resetForTesting();
  });

  it('synthesizes Web Audio nodes for attack, draw, death, victory, and respects mute/volume', () => {
    const mock = createMockAudioContext('suspended');
    const manager = new WebAudioManager({
      createContext: () => mock.ctx,
      storage: null,
      cooldownMs: 0,
    });

    const effects: SoundEffectType[] = ['attack', 'draw', 'death', 'victory'];
    for (const sfx of effects) {
      expect(manager.play(sfx)).toBe(true);
    }

    // Resumed suspended AudioContext automatically, routed via master GainNode, scheduled oscillators & noise bursts.
    expect(mock.resumeSpy).toHaveBeenCalled();
    expect(mock.oscillators.length).toBeGreaterThanOrEqual(8);
    expect(mock.noiseSources.length).toBeGreaterThanOrEqual(3); // draw, attack, death all include filtered noise transients
    expect(mock.oscillators.every(osc => osc.startTimes.length === 1 && osc.stopTimes.length === 1)).toBe(true);

    // Muting prevents scheduling new nodes and zeros master gain.
    manager.setPreferences({ muted: true });
    const countBeforeMute = mock.oscillators.length;
    expect(manager.play('attack')).toBe(false);
    expect(mock.oscillators.length).toBe(countBeforeMute);
    expect(mock.gains[0].gain.value).toBe(0);

    // Unmuting and raising volume updates master gain and resumes playback.
    manager.setPreferences({ muted: false, volume: 0.8 });
    expect(manager.play('victory')).toBe(true);
    expect(mock.gains[0].gain.value).toBe(0.8);
    expect(mock.oscillators.length).toBeGreaterThan(countBeforeMute);
  });

  it('safely no-ops when AudioContext is unavailable (SSR/Node)', () => {
    const manager = new WebAudioManager({ createContext: () => null, storage: null });
    expect(manager.play('attack')).toBe(false);
    expect(
      manager.handleGameEvent({
        type: 'ATTACK_DECLARED',
        attackerId: 'a1',
        targetId: 'a1:PENDING',
        playerId: 'p1',
        eventId: 'ssr-1',
      }),
    ).toBeNull();
  });

  it('maps battle engine GameEvents to sound effects cleanly including viewer-aware victory/defeat', () => {
    const cases: Array<[GameEvent, string | undefined, SoundEffectType | null]> = [
      [{ type: 'ATTACK_DECLARED', attackerId: 'a1', targetId: 'd1', playerId: 'p1', eventId: 'e1' }, 'p1', 'attack'],
      [{ type: 'CARD_DRAWN', instanceId: 'c1', playerId: 'p1', actorId: 'p1', eventId: 'e2' }, 'p1', 'draw'],
      [{ type: 'AVATAR_DESTROYED', instanceId: 'd1', ownerId: 'p2', controllerId: 'p2', actorId: 'p1', eventId: 'e3' }, 'p1', 'death'],
      [{ type: 'TOKEN_DESTROYED', instanceId: 't1', playerId: 'p2', eventId: 'e4' }, 'p1', 'death'],
      [{ type: 'PLAYER_DECKED_OUT', playerId: 'p2', eventId: 'e5' }, 'p1', 'victory'],
      [{ type: 'PLAYER_DECKED_OUT', playerId: 'p1', eventId: 'e6' }, 'p1', 'defeat'],
      [{ type: 'DAMAGE_DEALT', amount: 1, sourceId: 'a1', targetPlayerId: 'p2', actorId: 'p1', eventId: 'e7' }, 'p1', 'damage'],
      [{ type: 'LIFE_REVEALED', instanceId: 'l1', playerId: 'p2', actorId: 'p1', eventId: 'e8' }, 'p1', 'life_break'],
      [{ type: 'AVATAR_SUMMONED', instanceId: 'a1', playerId: 'p1', eventId: 'e9' }, 'p1', 'summon'],
      [{ type: 'MAGIC_PLAYED', instanceId: 'm1', subtype: 'Normal', playerId: 'p1', eventId: 'e10' }, 'p1', 'magic'],
      [{ type: 'PREVENTION_APPLIED', shieldId: 's1', kind: 'DESTRUCTION', actorId: 'p2', targetId: 'd1', targetPlayerId: 'p2', preventedAmount: 1, eventId: 'e11' }, 'p1', 'shield'],
      [{ type: 'BATTLE_ENDED', attackerId: 'a1', targetId: 'd1', playerId: 'p1', eventId: 'e12' }, 'p1', null],
    ];

    for (const [event, viewerId, expected] of cases) {
      expect(mapGameEventToSound(event, viewerId)).toBe(expected);
    }
  });

  it('triggers attack, draw, death, and victory sounds automatically when battle engine dispatches GameEvents', () => {
    const mock = createMockAudioContext('running');
    const manager = new WebAudioManager({
      createContext: () => mock.ctx,
      storage: null,
      cooldownMs: 0,
    });
    const playSpy = vi.spyOn(manager, 'play');
    const unsubscribe = attachBattleAudioSubscriber('p1', manager);

    try {
      // 1. Draw Phase -> CARD_DRAWN -> 'draw'
      const drawState = makeBattleState({ currentPhase: 'DRAW' });
      const afterDraw = executeDrawPhase(drawState);
      expect(playSpy).toHaveBeenCalledWith('draw');

      // 2. Combat: declareAttack -> ATTACK_DECLARED -> 'attack'
      const attacker = makeCard('p1-atk', { power: 5 });
      const defender = makeCard('p2-def', { power: 3 });
      const combatReady = makeBattleState({
        currentPhase: 'BATTLE',
        players: {
          ...afterDraw.players,
          p1: { ...afterDraw.players.p1, avatarZone: [attacker] },
          p2: { ...afterDraw.players.p2, avatarZone: [defender] },
        },
      });

      const declared = declareAttack(combatReady, attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p2',
        instanceId: defender.instanceId,
      })!;
      expect(declared).not.toBeNull();
      expect(playSpy).toHaveBeenCalledWith('attack');

      // 3. Battle resolution destroys defender -> AVATAR_DESTROYED -> 'death'
      const resolved = resolveDeclaredBattle(declared);
      expect(resolved.ok).toBe(true);
      expect(playSpy).toHaveBeenCalledWith('death');

      // 4. Opponent deck-out -> PLAYER_DECKED_OUT -> 'victory'
      appendGameEvents(resolved.state, [
        { type: 'PLAYER_DECKED_OUT', playerId: 'p2', eventId: `${resolved.state.id}:deckout:p2` },
      ]);
      expect(playSpy).toHaveBeenCalledWith('victory');

      // 5. Re-dispatching the exact same events (e.g. multiplayer SYNC) must deduplicate by eventId.
      const callsBeforeSync = playSpy.mock.calls.length;
      dispatchAudioForEvents(resolved.state.gameEvents!.map(item => item.event), 'p1', manager);
      expect(playSpy.mock.calls.length).toBe(callsBeforeSync);
    } finally {
      unsubscribe();
    }

    // After unsubscribe, future engine events must not trigger this subscriber.
    const callsAfterUnsubscribe = playSpy.mock.calls.length;
    appendGameEvents(makeBattleState(), [
      { type: 'ATTACK_DECLARED', attackerId: 'p1-a', targetId: 'p2-d', playerId: 'p1', eventId: 'after-unsub' },
    ]);
    expect(playSpy.mock.calls.length).toBe(callsAfterUnsubscribe);
  });

  it('pauses lobby music when the page is hidden and resumes when it becomes visible again', () => {
    const windowListeners = new Map<string, Set<() => void>>();
    const documentListeners = new Map<string, Set<() => void>>();
    let hidden = false;
    vi.stubGlobal('window', {
      addEventListener: (type: string, handler: () => void) => {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(handler);
      },
      removeEventListener: (type: string, handler: () => void) => {
        windowListeners.get(type)?.delete(handler);
      },
    });
    vi.stubGlobal('document', {
      get hidden() {
        return hidden;
      },
      addEventListener: (type: string, handler: () => void) => {
        if (!documentListeners.has(type)) documentListeners.set(type, new Set());
        documentListeners.get(type)!.add(handler);
      },
      removeEventListener: (type: string, handler: () => void) => {
        documentListeners.get(type)?.delete(handler);
      },
    });

    const audio = {
      src: '',
      loop: true,
      volume: 1,
      muted: false,
      paused: true,
      preload: 'auto' as const,
      currentTime: 0,
      play: async () => {
        audio.paused = false;
      },
      pause: () => {
        audio.paused = true;
      },
    };
    const sfx = new WebAudioManager({ storage: null });
    const music = new BackgroundMusicManager({ createAudio: () => audio, sfxManager: sfx });

    try {
      music.setActive(true);
      expect(audio.paused).toBe(false);

      // Leaving the app (tab/app switch, PWA backgrounded) pauses the music.
      hidden = true;
      for (const handler of documentListeners.get('visibilitychange') ?? []) handler();
      expect(audio.paused).toBe(true);

      // Coming back resumes the track from the music manager's own state.
      hidden = false;
      for (const handler of documentListeners.get('visibilitychange') ?? []) handler();
      expect(audio.paused).toBe(false);

      // pagehide (e.g. closing the PWA) pauses as well.
      for (const handler of windowListeners.get('pagehide') ?? []) handler();
      expect(audio.paused).toBe(true);

      // Deactivating the music detaches the lifecycle listeners entirely.
      music.setActive(false);
      expect(documentListeners.get('visibilitychange')?.size ?? 0).toBe(0);
      expect(windowListeners.get('pagehide')?.size ?? 0).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      music.resetForTesting();
      sfx.resetForTesting();
    }
  });
});
