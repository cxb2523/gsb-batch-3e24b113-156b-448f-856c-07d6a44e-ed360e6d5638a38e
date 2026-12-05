/**
 * @fileoverview Lifecycle tests for volume transitions (channel fades and ducking).
 *
 * These tests pin the invariant that a volume transition's lifecycle is strictly
 * bound to the playback item it was started for:
 *  - one transition per channel at a time; starting a new one cancels the old timer
 *  - track end, stopCurrentAudioInChannel and stopAllAudioInChannel cancel the
 *    channel's transition and restore ducked volumes on the other channels
 *  - loop replay never stacks transitions
 *  - destroyChannel leaves no timers and later transition calls never throw
 */

import {
  queueAudio,
  stopCurrentAudioInChannel,
  stopAllAudioInChannel,
  destroyChannel
} from '../src/core';
import {
  setVolumeDucking,
  clearVolumeDucking,
  transitionVolume,
  setChannelVolume,
  applyVolumeDucking,
  cancelVolumeTransition,
  hasActiveVolumeTransition
} from '../src/volume';
import { audioChannels } from '../src/info';
import { toMockAudioElement } from './setup';

/**
 * Waits long enough for all (short) real-timer transitions in this file to
 * settle. The shared test setup drives transition ticks with real timers, so a
 * small real wait is the deterministic way to let duration-based fades finish.
 */
const settleTransitions = async (ms: number = 200): Promise<void> => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
};

describe('Volume transition lifecycle', () => {
  beforeEach(() => {
    // The transition helpers choose requestAnimationFrame when present; force the
    // setTimeout branch so its clearTimeout lifecycle can be observed directly.
    delete (global as Record<string, unknown>).requestAnimationFrame;
    delete (global as Record<string, unknown>).cancelAnimationFrame;
    audioChannels.length = 0;
  });

  afterEach(() => {
    clearVolumeDucking();
    audioChannels.length = 0;
  });

  it('restores ducked channel volume after a normal track switch', async () => {
    const priorityChannel = 50;
    const backgroundChannel = 51;

    setVolumeDucking({
      duckTransitionDuration: 20,
      duckingVolume: 0.2,
      priorityChannel,
      priorityVolume: 1.0,
      restoreTransitionDuration: 20
    });

    // Background loop keeps playing across the priority item's lifetime.
    await queueAudio('background.mp3', backgroundChannel, { loop: true });

    const backgroundAudio = toMockAudioElement(audioChannels[backgroundChannel].queue[0]);
    backgroundAudio.volume = 1.0;
    audioChannels[backgroundChannel].volume = 1.0;

    // Priority item starts: the background channel is ducked to 20%.
    await queueAudio('announcement.mp3', priorityChannel);
    await applyVolumeDucking(priorityChannel);
    await settleTransitions();
    expect(backgroundAudio.volume).toBeCloseTo(0.2, 5);

    // The priority track finishes and leaves the queue: volumes must restore.
    await stopCurrentAudioInChannel(priorityChannel);
    await settleTransitions();

    expect(audioChannels[priorityChannel].queue.length).toBe(0);
    expect(backgroundAudio.volume).toBeCloseTo(1.0, 5);
    // The desired channel volume was preserved throughout the duck/restore cycle.
    expect(audioChannels[backgroundChannel].volume).toBe(1.0);
    expect(hasActiveVolumeTransition(backgroundChannel)).toBe(false);
    expect(hasActiveVolumeTransition(priorityChannel)).toBe(false);
  });

  it('keeps only the last transition when tracks are switched rapidly', async () => {
    const channelNumber = 52;
    await queueAudio('first.mp3', channelNumber);

    const firstAudio = audioChannels[channelNumber].queue[0];

    // Start a long fade, then immediately cut the current track short before the
    // fade has made meaningful progress.
    const firstTransition = transitionVolume(channelNumber, 0.1, 500);
    expect(hasActiveVolumeTransition(channelNumber)).toBe(true);

    await stopCurrentAudioInChannel(channelNumber);
    expect(hasActiveVolumeTransition(channelNumber)).toBe(false);

    await queueAudio('second.mp3', channelNumber);
    const secondAudio = audioChannels[channelNumber].queue[0];
    expect(secondAudio).not.toBe(firstAudio);

    // Two transitions are requested in quick succession on the new item.
    const earlierTransition = transitionVolume(channelNumber, 0.3, 500);
    const latestTransition = transitionVolume(channelNumber, 0.8, 500);

    // Exactly one transition is registered for the channel - the latest one.
    expect(hasActiveVolumeTransition(channelNumber)).toBe(true);

    await Promise.all([firstTransition, earlierTransition, latestTransition]);
    await settleTransitions(600);

    // The dequeued first item only received its single initial tick before the
    // stop; the cancelled fade's 0.1 target was never applied to it.
    expect(firstAudio.volume).toBeCloseTo(1, 1);
    // The current item reflects only the final transition's target volume.
    expect(secondAudio.volume).toBeCloseTo(0.8, 5);
    expect(audioChannels[channelNumber].volume).toBeCloseTo(0.8, 5);
    expect(hasActiveVolumeTransition(channelNumber)).toBe(false);
  });

  it('restores the other channels when an entire channel is stopped', async () => {
    const priorityChannel = 53;
    const backgroundChannel = 54;

    setVolumeDucking({
      duckTransitionDuration: 20,
      duckingVolume: 0.25,
      priorityChannel,
      priorityVolume: 1.0,
      restoreTransitionDuration: 20
    });

    await queueAudio('music.mp3', backgroundChannel, { loop: true });
    const backgroundAudio = toMockAudioElement(audioChannels[backgroundChannel].queue[0]);
    backgroundAudio.volume = 1.0;
    audioChannels[backgroundChannel].volume = 1.0;

    await queueAudio('voice.mp3', priorityChannel);
    await applyVolumeDucking(priorityChannel);
    await settleTransitions();
    expect(backgroundAudio.volume).toBeCloseTo(0.25, 5);

    // Wipe the whole priority channel (queue included).
    await stopAllAudioInChannel(priorityChannel);

    expect(audioChannels[priorityChannel].queue.length).toBe(0);
    expect(hasActiveVolumeTransition(priorityChannel)).toBe(false);

    // Restoration must still reach the background channel even though the stop
    // emptied the priority channel - previously restore early-returned here.
    await settleTransitions();
    expect(backgroundAudio.volume).toBeCloseTo(1.0, 5);
    expect(audioChannels[backgroundChannel].volume).toBe(1.0);
    expect(hasActiveVolumeTransition(backgroundChannel)).toBe(false);
  });

  it('leaves no residual timers after destroyChannel and tolerates later calls', async () => {
    const channelNumber = 55;

    // Spy on clearTimeout to prove the transition timer is actually cancelled
    // rather than merely dropped from the registry.
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');

    await queueAudio('doomed.mp3', channelNumber);

    // A transition is mid-flight when the channel is destroyed.
    const inFlightTransition = setChannelVolume(channelNumber, 0.2, 500);
    expect(hasActiveVolumeTransition(channelNumber)).toBe(true);

    await destroyChannel(channelNumber);

    expect(audioChannels[channelNumber]).toBeUndefined();
    expect(hasActiveVolumeTransition(channelNumber)).toBe(false);
    expect(clearTimeoutSpy).toHaveBeenCalled();

    // The in-flight promise resolves instead of hanging once its transition is
    // cancelled as part of destruction.
    await expect(inFlightTransition).resolves.toBeUndefined();

    // Transition-related calls on the destroyed channel must be safe no-ops.
    expect(() => cancelVolumeTransition(channelNumber)).not.toThrow();
    await expect(transitionVolume(channelNumber, 0.5, 20)).resolves.toBeUndefined();
    await expect(setChannelVolume(channelNumber, 0.5, 20)).resolves.toBeUndefined();
    expect(hasActiveVolumeTransition(channelNumber)).toBe(false);
  });

  it('does not stack transitions when a looping item replays', async () => {
    const channelNumber = 56;
    await queueAudio('loop.mp3', channelNumber, { loop: true });

    const loopAudio = toMockAudioElement(audioChannels[channelNumber].queue[0]);
    expect(loopAudio.loop).toBe(true);

    // A long fade is running when the looping item reaches its end.
    const fade = transitionVolume(channelNumber, 0.4, 500);
    expect(hasActiveVolumeTransition(channelNumber)).toBe(true);

    // Replay: the same element stays at queue head and is simply restarted.
    loopAudio.simulateEnded();

    // The item never left the queue, so the in-flight transition simply continues
    // instead of being cancelled and replaced by a stacked second transition.
    expect(audioChannels[channelNumber].queue.length).toBe(1);
    expect(audioChannels[channelNumber].queue[0]).toBe(loopAudio);
    expect(hasActiveVolumeTransition(channelNumber)).toBe(true);

    await fade;
    await settleTransitions(600);

    expect(hasActiveVolumeTransition(channelNumber)).toBe(false);
    expect(loopAudio.volume).toBeCloseTo(0.4, 5);
  });
});
