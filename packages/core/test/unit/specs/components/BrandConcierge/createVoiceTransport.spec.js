/*
Copyright 2025 Adobe. All rights reserved.
This file is licensed to you under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License. You may obtain a copy
of the License at http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed under
the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
OF ANY KIND, either express or implied. See the License for the specific language
governing permissions and limitations under the License.
*/
import { vi, beforeEach, afterEach, describe, it, expect } from "vitest";

const RoomEvent = {
  DataReceived: "dataReceived",
  TrackSubscribed: "trackSubscribed",
  TrackUnsubscribed: "trackUnsubscribed",
  ConnectionStateChanged: "connectionStateChanged",
  Disconnected: "disconnected",
};

const Track = {
  Kind: { Audio: "audio", Video: "video" },
};

const ConnectionState = {
  Connected: "connected",
  Reconnecting: "reconnecting",
  Disconnected: "disconnected",
};

const createLocalAudioTrack = vi.fn();
const RoomCtor = vi.fn();

vi.mock("livekit-client", () => ({
  Room: function Room(...args) {
    return RoomCtor(...args);
  },
  RoomEvent,
  Track,
  ConnectionState,
  createLocalAudioTrack: (...args) => createLocalAudioTrack(...args),
}));

const { default: createVoiceTransport } = await import(
  "../../../../../src/components/BrandConcierge/createVoiceTransport.js"
);

const makeMockTrack = () => ({
  mediaStream: { id: "stream-1" },
  mute: vi.fn().mockResolvedValue(undefined),
  unmute: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn(),
});

const makeMockRoom = () => {
  const handlers = new Map();
  const room = {
    name: "test-room",
    state: ConnectionState.Disconnected,
    localParticipant: {
      sid: "local-sid",
      publishTrack: vi.fn().mockResolvedValue(undefined),
      publishData: vi.fn().mockResolvedValue(undefined),
    },
    connect: vi.fn().mockImplementation(async () => {
      room.state = ConnectionState.Connected;
    }),
    disconnect: vi.fn().mockImplementation(async () => {
      room.state = ConnectionState.Disconnected;
    }),
    on: vi.fn((event, handler) => {
      handlers.set(event, handler);
      return room;
    }),
    emit: (event, ...args) => {
      const h = handlers.get(event);
      if (h) h(...args);
    },
    handlers,
  };
  return room;
};

describe("createVoiceTransport", () => {
  let transport;
  let mockRoom;
  let mockTrack;
  let callbacks;
  let mockLogger;

  beforeEach(() => {
    mockRoom = makeMockRoom();
    mockTrack = makeMockTrack();
    RoomCtor.mockReset();
    RoomCtor.mockReturnValue(mockRoom);
    createLocalAudioTrack.mockReset();
    createLocalAudioTrack.mockResolvedValue(mockTrack);

    callbacks = {
      onDataChannelMessage: vi.fn(),
      onRemoteAudioTrackSubscribed: vi.fn(),
      onRemoteAudioTrackUnsubscribed: vi.fn(),
      onRemoteAudioBlocked: vi.fn(),
      onLocalTrackPublished: vi.fn(),
      onRoomStateChange: vi.fn(),
      onError: vi.fn(),
    };

    mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    transport = createVoiceTransport({ logger: mockLogger });
  });

  afterEach(() => {
    document
      .querySelectorAll("audio")
      .forEach((el) => el.remove());
  });

  describe("requestMicPermission", () => {
    it("creates a local audio track with AEC, NS, and AGC options", async () => {
      await transport.requestMicPermission();
      expect(createLocalAudioTrack).toHaveBeenCalledWith({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
    });

    it("is a no-op when a track has already been pre-acquired", async () => {
      await transport.requestMicPermission();
      await transport.requestMicPermission();
      expect(createLocalAudioTrack).toHaveBeenCalledTimes(1);
    });

    it("returns the in-flight promise when called twice concurrently", async () => {
      let resolveTrack;
      createLocalAudioTrack.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveTrack = resolve;
        }),
      );

      const a = transport.requestMicPermission();
      const b = transport.requestMicPermission();
      resolveTrack(mockTrack);
      await Promise.all([a, b]);

      expect(createLocalAudioTrack).toHaveBeenCalledTimes(1);
    });

    it("propagates errors from createLocalAudioTrack", async () => {
      createLocalAudioTrack.mockRejectedValueOnce(new Error("nope"));
      await expect(transport.requestMicPermission()).rejects.toThrow("nope");
    });
  });

  describe("connectRoom", () => {
    it("constructs a Room, connects with url+token, and wires events", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk.example", "token-abc", callbacks);

      expect(RoomCtor).toHaveBeenCalledTimes(1);
      expect(mockRoom.connect).toHaveBeenCalledWith(
        "wss://lk.example",
        "token-abc",
      );
      expect(mockRoom.on).toHaveBeenCalledWith(
        RoomEvent.DataReceived,
        expect.any(Function),
      );
      expect(mockRoom.on).toHaveBeenCalledWith(
        RoomEvent.TrackSubscribed,
        expect.any(Function),
      );
      expect(mockRoom.on).toHaveBeenCalledWith(
        RoomEvent.TrackUnsubscribed,
        expect.any(Function),
      );
      expect(mockRoom.on).toHaveBeenCalledWith(
        RoomEvent.ConnectionStateChanged,
        expect.any(Function),
      );
      expect(mockRoom.on).toHaveBeenCalledWith(
        RoomEvent.Disconnected,
        expect.any(Function),
      );
    });

    it("uses pre-acquired track when requestMicPermission ran first", async () => {
      await transport.requestMicPermission();
      createLocalAudioTrack.mockClear();

      await transport.connectRoom("wss://lk", "tok", callbacks);

      expect(createLocalAudioTrack).not.toHaveBeenCalled();
      expect(mockRoom.localParticipant.publishTrack).toHaveBeenCalledWith(
        mockTrack,
      );
    });

    it("throws when publishMic is true (default) and no mic was pre-acquired", async () => {
      await expect(
        transport.connectRoom("wss://lk", "tok", callbacks),
      ).rejects.toThrow(/pre-acquired mic track/);
      expect(RoomCtor).not.toHaveBeenCalled();
    });

    it("connects without publishing when publishMic is false (listen-only)", async () => {
      await transport.connectRoom("wss://lk", "tok", callbacks, {
        publishMic: false,
      });

      expect(RoomCtor).toHaveBeenCalledTimes(1);
      expect(mockRoom.connect).toHaveBeenCalledWith("wss://lk", "tok");
      // No track was created or published
      expect(createLocalAudioTrack).not.toHaveBeenCalled();
      expect(mockRoom.localParticipant.publishTrack).not.toHaveBeenCalled();
      expect(callbacks.onLocalTrackPublished).not.toHaveBeenCalled();
      // But room state still goes to connected
      expect(callbacks.onRoomStateChange).toHaveBeenCalledWith("connected");
    });

    it("listen-only mode does not require a pre-acquired mic track", async () => {
      // Even though no requestMicPermission was called, this must succeed
      await expect(
        transport.connectRoom("wss://lk", "tok", callbacks, {
          publishMic: false,
        }),
      ).resolves.toBeUndefined();
    });

    it("fires onLocalTrackPublished with the media stream", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
      expect(callbacks.onLocalTrackPublished).toHaveBeenCalledWith(
        mockTrack.mediaStream,
      );
    });

    it("fires onRoomStateChange('connected') after connecting", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
      expect(callbacks.onRoomStateChange).toHaveBeenCalledWith("connected");
    });

    it("disconnects the existing room before reconnecting and notifies the new callbacks", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
      const firstRoom = mockRoom;
      const firstTrack = mockTrack;

      mockRoom = makeMockRoom();
      mockTrack = makeMockTrack();
      RoomCtor.mockReturnValue(mockRoom);
      createLocalAudioTrack.mockResolvedValue(mockTrack);

      const newCallbacks = {
        ...callbacks,
        onLocalTrackPublished: vi.fn(),
        onRoomStateChange: vi.fn(),
      };

      // Acquire a new mic for the second session
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk2", "tok2", newCallbacks);

      expect(firstRoom.disconnect).toHaveBeenCalled();
      expect(firstTrack.stop).toHaveBeenCalled();
      expect(mockRoom.connect).toHaveBeenCalledWith("wss://lk2", "tok2");
      expect(newCallbacks.onLocalTrackPublished).toHaveBeenCalledWith(
        mockTrack.mediaStream,
      );
      expect(newCallbacks.onRoomStateChange).toHaveBeenCalledWith("connected");
    });
  });

  describe("disconnectRoom", () => {
    it("stops the local track, disconnects the room, and notifies", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
      callbacks.onRoomStateChange.mockClear();

      await transport.disconnectRoom();

      expect(mockTrack.stop).toHaveBeenCalled();
      expect(mockRoom.disconnect).toHaveBeenCalled();
      expect(callbacks.onRoomStateChange).toHaveBeenCalledWith("disconnected");
    });

    it("removes the remote audio element when one is attached", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);

      const audioEl = document.createElement("audio");
      audioEl.play = vi.fn().mockResolvedValue(undefined);
      audioEl.pause = vi.fn();
      mockRoom.emit(
        RoomEvent.TrackSubscribed,
        { kind: Track.Kind.Audio, sid: "remote-1", attach: () => audioEl },
        {},
        {},
      );
      expect(document.body.contains(audioEl)).toBe(true);

      await transport.disconnectRoom();
      expect(document.body.contains(audioEl)).toBe(false);
    });

    it("stops a pre-acquired track that was never used", async () => {
      await transport.requestMicPermission();
      await transport.disconnectRoom();
      expect(mockTrack.stop).toHaveBeenCalled();
    });
  });

  describe("isConnected", () => {
    it("returns false when no room exists", () => {
      expect(transport.isConnected()).toBe(false);
    });

    it("returns true when room state is Connected", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
      expect(transport.isConnected()).toBe(true);
    });

    it("returns false after disconnect", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
      await transport.disconnectRoom();
      expect(transport.isConnected()).toBe(false);
    });
  });

  describe("mute / unmute", () => {
    it("muteLocalAudio is a no-op when no track is present", async () => {
      await expect(transport.muteLocalAudio()).resolves.toBeUndefined();
    });

    it("unmuteLocalAudio is a no-op when no track is present", async () => {
      await expect(transport.unmuteLocalAudio()).resolves.toBeUndefined();
    });

    it("muteLocalAudio mutes the published track", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
      await transport.muteLocalAudio();
      expect(mockTrack.mute).toHaveBeenCalled();
    });

    it("unmuteLocalAudio unmutes the published track", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
      await transport.unmuteLocalAudio();
      expect(mockTrack.unmute).toHaveBeenCalled();
    });
  });

  describe("sendTextPrompt", () => {
    it("publishes a JSON-encoded text_prompt payload on the text-input topic", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
      await transport.sendTextPrompt("turn-7", "hello");

      expect(mockRoom.localParticipant.publishData).toHaveBeenCalledTimes(1);
      const [encoded, opts] =
        mockRoom.localParticipant.publishData.mock.calls[0];
      const decoded = new TextDecoder("utf-8").decode(encoded);
      expect(JSON.parse(decoded)).toEqual({
        type: "text_prompt",
        turn_id: "turn-7",
        text: "hello",
      });
      expect(opts).toEqual({ topic: "bc-text-input", reliable: true });
    });

    it("throws when not connected to a room", async () => {
      await expect(transport.sendTextPrompt("t", "x")).rejects.toThrow(
        /not connected/,
      );
    });
  });

  describe("room event wiring", () => {
    beforeEach(async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);
    });

    it("dispatches data channel messages parsed from UTF-8 JSON", () => {
      const payload = new TextEncoder().encode(
        JSON.stringify({ kind: "transcript", text: "hi" }),
      );
      mockRoom.emit(RoomEvent.DataReceived, payload, {}, undefined, "bc-voice");
      expect(callbacks.onDataChannelMessage).toHaveBeenCalledWith("bc-voice", {
        kind: "transcript",
        text: "hi",
      });
    });

    it("ignores DataReceived events without a topic", () => {
      const payload = new TextEncoder().encode("{}");
      mockRoom.emit(RoomEvent.DataReceived, payload, {}, undefined, undefined);
      expect(callbacks.onDataChannelMessage).not.toHaveBeenCalled();
    });

    it("does not crash on malformed JSON data channel messages", () => {
      const payload = new TextEncoder().encode("not json");
      expect(() =>
        mockRoom.emit(RoomEvent.DataReceived, payload, {}, undefined, "x"),
      ).not.toThrow();
      expect(callbacks.onDataChannelMessage).not.toHaveBeenCalled();
    });

    it("attaches remote audio tracks and notifies", () => {
      const audioEl = document.createElement("audio");
      audioEl.play = vi.fn().mockResolvedValue(undefined);
      const track = {
        kind: Track.Kind.Audio,
        sid: "remote-audio-1",
        attach: vi.fn().mockReturnValue(audioEl),
      };

      mockRoom.emit(RoomEvent.TrackSubscribed, track, {}, {});

      expect(track.attach).toHaveBeenCalled();
      expect(audioEl.autoplay).toBe(true);
      expect(document.body.contains(audioEl)).toBe(true);
      expect(callbacks.onRemoteAudioTrackSubscribed).toHaveBeenCalledWith(
        audioEl,
      );
    });

    it("ignores non-audio TrackSubscribed events", () => {
      mockRoom.emit(
        RoomEvent.TrackSubscribed,
        { kind: Track.Kind.Video, attach: vi.fn() },
        {},
        {},
      );
      expect(callbacks.onRemoteAudioTrackSubscribed).not.toHaveBeenCalled();
    });

    it("ignores non-audio TrackUnsubscribed events", () => {
      mockRoom.emit(RoomEvent.TrackUnsubscribed, { kind: Track.Kind.Video });
      expect(callbacks.onRemoteAudioTrackUnsubscribed).not.toHaveBeenCalled();
    });

    it("removes the audio element on TrackUnsubscribed and notifies", () => {
      const audioEl = document.createElement("audio");
      audioEl.play = vi.fn().mockResolvedValue(undefined);
      audioEl.pause = vi.fn();
      mockRoom.emit(
        RoomEvent.TrackSubscribed,
        { kind: Track.Kind.Audio, sid: "r", attach: () => audioEl },
        {},
        {},
      );

      mockRoom.emit(RoomEvent.TrackUnsubscribed, { kind: Track.Kind.Audio });

      expect(document.body.contains(audioEl)).toBe(false);
      expect(callbacks.onRemoteAudioTrackUnsubscribed).toHaveBeenCalled();
    });

    it("maps ConnectionStateChanged transitions to public state names", () => {
      callbacks.onRoomStateChange.mockClear();

      mockRoom.emit(
        RoomEvent.ConnectionStateChanged,
        ConnectionState.Reconnecting,
      );
      mockRoom.emit(
        RoomEvent.ConnectionStateChanged,
        ConnectionState.Connected,
      );
      mockRoom.emit(
        RoomEvent.ConnectionStateChanged,
        ConnectionState.Disconnected,
      );

      expect(callbacks.onRoomStateChange.mock.calls.map((c) => c[0])).toEqual([
        "reconnecting",
        "connected",
        "disconnected",
      ]);
    });

    it("ignores unknown ConnectionState values", () => {
      callbacks.onRoomStateChange.mockClear();
      mockRoom.emit(RoomEvent.ConnectionStateChanged, "weird-state");
      expect(callbacks.onRoomStateChange).not.toHaveBeenCalled();
    });

    it("fires onRoomStateChange('disconnected') on the Disconnected event", () => {
      callbacks.onRoomStateChange.mockClear();
      mockRoom.emit(RoomEvent.Disconnected, "server_shutdown");
      expect(callbacks.onRoomStateChange).toHaveBeenCalledWith("disconnected");
    });
  });

  describe("autoplay-blocked fallback", () => {
    let audioEl;
    let playMock;
    let makeAudioTrack;

    const flush = async () => {
      // run microtasks AND any queued .catch handlers
      for (let i = 0; i < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.resolve();
      }
    };

    beforeEach(async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);

      makeAudioTrack = (mock) => {
        audioEl = document.createElement("audio");
        audioEl.play = mock;
        audioEl.pause = vi.fn();
        return {
          kind: Track.Kind.Audio,
          sid: "remote-audio-test",
          attach: () => audioEl,
        };
      };
    });

    it("retries play() on keydown after autoplay is blocked", async () => {
      playMock = vi
        .fn()
        .mockRejectedValueOnce(new Error("NotAllowedError"))
        .mockResolvedValueOnce(undefined);

      mockRoom.emit(RoomEvent.TrackSubscribed, makeAudioTrack(playMock), {}, {});
      await flush();
      expect(playMock).toHaveBeenCalledTimes(1);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      await flush();

      expect(playMock).toHaveBeenCalledTimes(2);
    });

    it("retries play() on touchstart after autoplay is blocked", async () => {
      playMock = vi
        .fn()
        .mockRejectedValueOnce(new Error("NotAllowedError"))
        .mockResolvedValueOnce(undefined);

      mockRoom.emit(RoomEvent.TrackSubscribed, makeAudioTrack(playMock), {}, {});
      await flush();

      // Use a plain Event since TouchEvent constructor is not available in all envs
      document.dispatchEvent(new Event("touchstart", { bubbles: true }));
      await flush();

      expect(playMock).toHaveBeenCalledTimes(2);
    });

    it("retries play() on pointerdown after autoplay is blocked", async () => {
      playMock = vi
        .fn()
        .mockRejectedValueOnce(new Error("NotAllowedError"))
        .mockResolvedValueOnce(undefined);

      mockRoom.emit(RoomEvent.TrackSubscribed, makeAudioTrack(playMock), {}, {});
      await flush();

      document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      await flush();

      expect(playMock).toHaveBeenCalledTimes(2);
    });

    it("invokes onRemoteAudioBlocked with the audio element when play() is blocked", async () => {
      playMock = vi.fn().mockRejectedValue(new Error("NotAllowedError"));

      mockRoom.emit(RoomEvent.TrackSubscribed, makeAudioTrack(playMock), {}, {});
      await flush();

      expect(callbacks.onRemoteAudioBlocked).toHaveBeenCalledWith(audioEl);
    });

    it("does not invoke onRemoteAudioBlocked when play() succeeds", async () => {
      playMock = vi.fn().mockResolvedValue(undefined);

      mockRoom.emit(RoomEvent.TrackSubscribed, makeAudioTrack(playMock), {}, {});
      await flush();

      expect(callbacks.onRemoteAudioBlocked).not.toHaveBeenCalled();
    });

    it("removes document gesture listeners when the track is unsubscribed without a user click", async () => {
      playMock = vi.fn().mockRejectedValue(new Error("blocked"));

      mockRoom.emit(RoomEvent.TrackSubscribed, makeAudioTrack(playMock), {}, {});
      await flush();
      expect(playMock).toHaveBeenCalledTimes(1);

      mockRoom.emit(RoomEvent.TrackUnsubscribed, { kind: Track.Kind.Audio });

      document.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      await flush();

      // play() was called once before unsubscribe; never again after
      expect(playMock).toHaveBeenCalledTimes(1);
    });

    it("removes document gesture listeners on disconnect", async () => {
      playMock = vi.fn().mockRejectedValue(new Error("blocked"));

      mockRoom.emit(RoomEvent.TrackSubscribed, makeAudioTrack(playMock), {}, {});
      await flush();

      await transport.disconnectRoom();

      document.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      await flush();

      expect(playMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("disconnect timeout", () => {
    it("resolves even when room.disconnect() never settles", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);

      // override the resolved disconnect with a hang
      mockRoom.disconnect = vi.fn(() => new Promise(() => {}));

      vi.useFakeTimers();
      try {
        const p = transport.disconnectRoom();
        // The implementation should race against an internal timeout.
        // Advance well past any reasonable timeout window.
        await vi.advanceTimersByTimeAsync(10_000);
        await p;
      } finally {
        vi.useRealTimers();
      }

      // After a timed-out disconnect, calling again should still work
      expect(transport.isConnected()).toBe(false);
    });

    it("continues teardown when a local-track stop throws", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);

      mockTrack.stop = vi.fn(() => {
        throw new Error("track.stop boom");
      });
      callbacks.onRoomStateChange.mockClear();

      await expect(transport.disconnectRoom()).resolves.toBeUndefined();

      // room.disconnect was still called, callbacks were still notified
      expect(mockRoom.disconnect).toHaveBeenCalled();
      expect(callbacks.onRoomStateChange).toHaveBeenCalledWith("disconnected");
    });

    it("continues teardown when a pre-acquired mic track stop throws", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);

      // After connectRoom consumes preAcquiredTrack, manually re-seed one and
      // disconnect; the only way to exercise the pre-acquired-track guard is
      // to ensure preAcquiredTrack is non-null at disconnect time.
      // Simulate by requesting again without connecting.
      const throwingTrack = makeMockTrack();
      throwingTrack.stop = vi.fn(() => {
        throw new Error("pre-acquired stop boom");
      });
      createLocalAudioTrack.mockResolvedValueOnce(throwingTrack);
      await transport.requestMicPermission();

      callbacks.onRoomStateChange.mockClear();

      await expect(transport.disconnectRoom()).resolves.toBeUndefined();

      expect(throwingTrack.stop).toHaveBeenCalled();
      expect(mockRoom.disconnect).toHaveBeenCalled();
      expect(callbacks.onRoomStateChange).toHaveBeenCalledWith("disconnected");
    });

    it("logs and completes teardown when room.disconnect() rejects", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);

      mockRoom.disconnect = vi
        .fn()
        .mockRejectedValue(new Error("disconnect boom"));
      callbacks.onRoomStateChange.mockClear();

      await expect(transport.disconnectRoom()).resolves.toBeUndefined();

      expect(mockRoom.disconnect).toHaveBeenCalled();
      expect(callbacks.onRoomStateChange).toHaveBeenCalledWith("disconnected");
    });

    it("continues teardown when the remote audio element pause throws", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);

      const audioEl = document.createElement("audio");
      audioEl.play = vi.fn().mockResolvedValue(undefined);
      audioEl.pause = vi.fn(() => {
        throw new Error("pause boom");
      });
      mockRoom.emit(
        RoomEvent.TrackSubscribed,
        { kind: Track.Kind.Audio, sid: "r", attach: () => audioEl },
        {},
        {},
      );
      callbacks.onRoomStateChange.mockClear();

      await expect(transport.disconnectRoom()).resolves.toBeUndefined();

      // Local track stop and room.disconnect both still ran past the audio throw
      expect(mockTrack.stop).toHaveBeenCalled();
      expect(mockRoom.disconnect).toHaveBeenCalled();
      expect(callbacks.onRoomStateChange).toHaveBeenCalledWith("disconnected");
    });

    it("cleans up resources (audio element, local track) before awaiting room.disconnect", async () => {
      await transport.requestMicPermission();
      await transport.connectRoom("wss://lk", "tok", callbacks);

      const trackForCleanup = mockTrack;
      const audioElForCleanup = document.createElement("audio");
      audioElForCleanup.play = vi.fn().mockResolvedValue(undefined);
      audioElForCleanup.pause = vi.fn();
      mockRoom.emit(
        RoomEvent.TrackSubscribed,
        { kind: Track.Kind.Audio, sid: "r", attach: () => audioElForCleanup },
        {},
        {},
      );

      const order = [];
      trackForCleanup.stop = vi.fn(() => order.push("track.stop"));
      audioElForCleanup.pause = vi.fn(() => order.push("audio.pause"));
      mockRoom.disconnect = vi.fn(async () => {
        order.push("room.disconnect");
      });

      await transport.disconnectRoom();

      // Audio element + track stop must complete before room.disconnect runs
      expect(order.indexOf("audio.pause")).toBeLessThan(
        order.indexOf("room.disconnect"),
      );
      expect(order.indexOf("track.stop")).toBeLessThan(
        order.indexOf("room.disconnect"),
      );
    });
  });
});
