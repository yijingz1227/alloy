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
import { vi, beforeEach, describe, it, expect } from "vitest";
import createVoiceCommands from "../../../../../src/components/BrandConcierge/createVoiceCommands.js";
import flushPromiseChains from "../../../helpers/flushPromiseChains.js";
import createMockReadableStream from "./helpers/createMockReadableStream.js";

const sseChunk = (json) =>
  new TextEncoder().encode(`data: ${JSON.stringify(json)}\n\n`);

const buildDeps = ({
  streamChunks = [],
  voicePayload = null,
  sticky = false,
  responseStatus = 200,
} = {}) => {
  const mockEvent = {
    mergeQuery: vi.fn(),
    mergeXdm: vi.fn(),
    mergeMeta: vi.fn(),
    finalize: vi.fn(),
  };

  const transport = {
    requestMicPermission: vi.fn().mockResolvedValue(undefined),
    connectRoom: vi.fn().mockResolvedValue(undefined),
    disconnectRoom: vi.fn().mockResolvedValue(undefined),
    sendTextPrompt: vi.fn().mockResolvedValue(undefined),
    muteLocalAudio: vi.fn().mockResolvedValue(undefined),
    unmuteLocalAudio: vi.fn().mockResolvedValue(undefined),
    isConnected: vi.fn().mockReturnValue(false),
  };

  const createResponse = vi.fn().mockReturnValue({
    getPayloadsByType: () =>
      voicePayload
        ? [{ response: { voice: voicePayload } }]
        : [{ response: {} }],
  });

  return {
    mockEvent,
    transport,
    createResponse,
    deps: {
      transport,
      eventManager: { createEvent: vi.fn().mockReturnValue(mockEvent) },
      config: {
        edgeDomain: "edge.adobedc.net",
        datastreamId: "test-datastream",
        onBeforeEventSend: vi.fn(),
        conversation: {
          stickyConversationSession: sticky,
          streamTimeout: 10000,
        },
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sendConversationServiceRequest: vi.fn().mockResolvedValue({
        ok: true,
        status: responseStatus,
        body: createMockReadableStream(streamChunks),
      }),
      buildEndpointUrl: vi.fn().mockReturnValue("https://test/voice"),
      cookieTransfer: {
        cookiesToPayload: vi.fn(),
        responseToCookies: vi.fn(),
      },
      createResponse,
      decodeKndctrCookie: vi.fn().mockReturnValue("ecid-1"),
      lifecycle: { onBeforeEvent: vi.fn().mockResolvedValue(undefined) },
      consent: { current: vi.fn().mockReturnValue({ state: "in" }) },
      session: { id: "session-1" },
    },
  };
};

describe("createVoiceCommands", () => {
  describe("command surface", () => {
    let commands;

    beforeEach(() => {
      commands = createVoiceCommands(buildDeps().deps);
    });

    it("registers all expected voice commands", () => {
      expect(Object.keys(commands).sort()).toEqual(
        [
          "bootstrapVoice",
          "endVoiceSession",
          "muteVoice",
          "refreshVoiceToken",
          "requestMicPermission",
          "sendTextPrompt",
          "sendVoiceTurn",
          "unmuteVoice",
        ].sort(),
      );
    });

    it("each command exposes a run function", () => {
      for (const name of Object.keys(commands)) {
        expect(typeof commands[name].run).toBe("function");
      }
    });

    it("bootstrapVoice and sendTextPrompt expose option validators", () => {
      expect(typeof commands.bootstrapVoice.optionsValidator).toBe("function");
      expect(typeof commands.sendTextPrompt.optionsValidator).toBe("function");
      expect(typeof commands.endVoiceSession.optionsValidator).toBe("function");
    });
  });

  describe("simple delegations to transport", () => {
    it("sendTextPrompt forwards (turnId, text) to the transport", async () => {
      const { transport, deps } = buildDeps();
      const cmds = createVoiceCommands(deps);
      await cmds.sendTextPrompt.run({ text: "hello", turnId: "t-1" });
      expect(transport.sendTextPrompt).toHaveBeenCalledWith("t-1", "hello");
    });

    it("muteVoice delegates to transport.muteLocalAudio", async () => {
      const { transport, deps } = buildDeps();
      const cmds = createVoiceCommands(deps);
      await cmds.muteVoice.run();
      expect(transport.muteLocalAudio).toHaveBeenCalled();
    });

    it("unmuteVoice delegates to transport.unmuteLocalAudio", async () => {
      const { transport, deps } = buildDeps();
      const cmds = createVoiceCommands(deps);
      await cmds.unmuteVoice.run();
      expect(transport.unmuteLocalAudio).toHaveBeenCalled();
    });

    it("requestMicPermission delegates to transport.requestMicPermission", async () => {
      const { transport, deps } = buildDeps();
      const cmds = createVoiceCommands(deps);
      await cmds.requestMicPermission.run();
      expect(transport.requestMicPermission).toHaveBeenCalled();
    });
  });

  describe("no-op commands", () => {
    it("refreshVoiceToken resolves and warns", async () => {
      const { deps } = buildDeps();
      const cmds = createVoiceCommands(deps);
      await expect(cmds.refreshVoiceToken.run()).resolves.toBeUndefined();
      expect(deps.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("refreshVoiceToken"),
      );
    });

    it("sendVoiceTurn resolves and warns", async () => {
      const { deps } = buildDeps();
      const cmds = createVoiceCommands(deps);
      await expect(cmds.sendVoiceTurn.run()).resolves.toBeUndefined();
      expect(deps.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("sendVoiceTurn"),
      );
    });
  });

  describe("endVoiceSession", () => {
    it("calls transport.disconnectRoom and logs the reason", async () => {
      const { transport, deps } = buildDeps();
      const cmds = createVoiceCommands(deps);

      await cmds.endVoiceSession.run({ reason: "page_close" });

      expect(transport.disconnectRoom).toHaveBeenCalled();
      expect(deps.logger.info).toHaveBeenCalledWith(
        expect.stringContaining("page_close"),
      );
    });

    it("clears active callbacks so later stream chunks do not fire them", async () => {
      const voicePayload = {
        type: "livekit_session",
        livekitUrl: "wss://lk",
        token: "tok",
      };
      const { transport, deps } = buildDeps({
        streamChunks: [sseChunk({ type: "ack" })],
        voicePayload,
      });
      const cmds = createVoiceCommands(deps);

      const onDataChannelMessage = vi.fn();
      await cmds.bootstrapVoice.run({
        onStreamResponse: vi.fn(),
        onDataChannelMessage,
      });
      await flushPromiseChains();

      // Grab the callbacks bag the commands passed to transport.connectRoom
      const wired = transport.connectRoom.mock.calls[0][2];

      await cmds.endVoiceSession.run({ reason: "user_ended" });

      // After endVoiceSession, the wired data-channel callback should be a no-op
      wired.onDataChannelMessage("bc-voice", { hello: "world" });
      expect(onDataChannelMessage).not.toHaveBeenCalled();
    });
  });

  describe("bootstrapVoice", () => {
    it("sends a livekit-bootstrap conversation event", async () => {
      const { deps, mockEvent } = buildDeps();
      const cmds = createVoiceCommands(deps);

      await cmds.bootstrapVoice.run({ onStreamResponse: vi.fn() });
      await flushPromiseChains();

      expect(deps.eventManager.createEvent).toHaveBeenCalled();
      expect(mockEvent.mergeQuery).toHaveBeenCalledWith({
        conversation: {
          surfaces: [expect.any(String)],
          data: { type: "livekit-bootstrap", publishMic: true },
        },
      });
      expect(deps.sendConversationServiceRequest).toHaveBeenCalled();
    });

    it("includes features in the event data when provided", async () => {
      const { deps, mockEvent } = buildDeps();
      const cmds = createVoiceCommands(deps);

      await cmds.bootstrapVoice.run({
        onStreamResponse: vi.fn(),
        features: { vad: true },
      });
      await flushPromiseChains();

      expect(mockEvent.mergeQuery).toHaveBeenCalledWith({
        conversation: {
          surfaces: [expect.any(String)],
          data: {
            type: "livekit-bootstrap",
            publishMic: true,
            features: { vad: true },
          },
        },
      });
    });

    it("acquires mic permission before sending the conversation event (voice mode)", async () => {
      const { transport, deps } = buildDeps();
      const callOrder = [];
      transport.requestMicPermission.mockImplementation(async () => {
        callOrder.push("requestMicPermission");
      });
      deps.sendConversationServiceRequest.mockImplementation(async () => {
        callOrder.push("sendConversationServiceRequest");
        return { ok: true, status: 200, body: createMockReadableStream([]) };
      });
      const cmds = createVoiceCommands(deps);

      await cmds.bootstrapVoice.run({ onStreamResponse: vi.fn() });
      await flushPromiseChains();

      expect(callOrder).toEqual([
        "requestMicPermission",
        "sendConversationServiceRequest",
      ]);
    });

    it("aborts on mic permission denial without sending a conversation event", async () => {
      const { transport, deps } = buildDeps();
      transport.requestMicPermission.mockRejectedValue(
        new Error("NotAllowedError"),
      );
      const cmds = createVoiceCommands(deps);
      const onStreamResponse = vi.fn();

      await cmds.bootstrapVoice.run({ onStreamResponse });
      await flushPromiseChains();

      expect(deps.sendConversationServiceRequest).not.toHaveBeenCalled();
      expect(transport.connectRoom).not.toHaveBeenCalled();
      expect(deps.logger.error).toHaveBeenCalledWith(
        "bootstrapVoice: mic permission denied",
        expect.any(Error),
      );
      expect(onStreamResponse).toHaveBeenCalledWith({
        error: expect.objectContaining({ message: "NotAllowedError" }),
      });
    });

    it("listen-only mode skips requestMicPermission and connects with publishMic=false", async () => {
      const voicePayload = {
        type: "livekit_session",
        livekitUrl: "wss://lk",
        token: "tk",
      };
      const { transport, deps } = buildDeps({
        streamChunks: [sseChunk({ type: "session" })],
        voicePayload,
      });
      const cmds = createVoiceCommands(deps);

      await cmds.bootstrapVoice.run({
        onStreamResponse: vi.fn(),
        publishMic: false,
      });
      await flushPromiseChains();

      expect(transport.requestMicPermission).not.toHaveBeenCalled();
      expect(transport.connectRoom).toHaveBeenCalledWith(
        "wss://lk",
        "tk",
        expect.any(Object),
        { publishMic: false },
      );
    });

    it("listen-only mode propagates publishMic=false to the bootstrap event data", async () => {
      const { deps, mockEvent } = buildDeps();
      const cmds = createVoiceCommands(deps);

      await cmds.bootstrapVoice.run({
        onStreamResponse: vi.fn(),
        publishMic: false,
      });
      await flushPromiseChains();

      expect(mockEvent.mergeQuery).toHaveBeenCalledWith({
        conversation: {
          surfaces: [expect.any(String)],
          data: { type: "livekit-bootstrap", publishMic: false },
        },
      });
    });

    it("connects the transport when a livekit_session payload arrives", async () => {
      const voicePayload = {
        type: "livekit_session",
        livekitUrl: "wss://lk.example",
        token: "tk",
      };
      const { transport, deps } = buildDeps({
        streamChunks: [sseChunk({ type: "session" })],
        voicePayload,
      });
      const cmds = createVoiceCommands(deps);

      await cmds.bootstrapVoice.run({ onStreamResponse: vi.fn() });
      await flushPromiseChains();

      expect(transport.connectRoom).toHaveBeenCalledWith(
        "wss://lk.example",
        "tk",
        expect.objectContaining({
          onDataChannelMessage: expect.any(Function),
          onRemoteAudioTrackSubscribed: expect.any(Function),
          onRemoteAudioTrackUnsubscribed: expect.any(Function),
          onLocalTrackPublished: expect.any(Function),
          onRoomStateChange: expect.any(Function),
        }),
        { publishMic: true },
      );
    });

    it("does not connect the transport when no livekit_session payload arrives", async () => {
      const { transport, deps } = buildDeps({
        streamChunks: [sseChunk({ type: "other" })],
        voicePayload: null,
      });
      const cmds = createVoiceCommands(deps);

      await cmds.bootstrapVoice.run({ onStreamResponse: vi.fn() });
      await flushPromiseChains();

      expect(transport.connectRoom).not.toHaveBeenCalled();
    });

    it("forwards stream-response payloads to onStreamResponse", async () => {
      const voicePayload = {
        type: "livekit_session",
        livekitUrl: "wss://lk",
        token: "t",
      };
      const { deps } = buildDeps({
        streamChunks: [sseChunk({ type: "session" })],
        voicePayload,
      });
      const cmds = createVoiceCommands(deps);

      const onStreamResponse = vi.fn();
      await cmds.bootstrapVoice.run({ onStreamResponse });
      await flushPromiseChains();

      expect(onStreamResponse).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            response: expect.objectContaining({ voice: voicePayload }),
          }),
        ]),
      );
    });

    it("routes wired transport callbacks back to the user's bootstrap callbacks", async () => {
      const voicePayload = {
        type: "livekit_session",
        livekitUrl: "wss://lk",
        token: "t",
      };
      const { transport, deps } = buildDeps({
        streamChunks: [sseChunk({ type: "session" })],
        voicePayload,
      });
      const cmds = createVoiceCommands(deps);

      const onDataChannelMessage = vi.fn();
      const onRemoteAudioTrack = vi.fn();
      const onRemoteAudioTrackEnd = vi.fn();
      const onRemoteAudioBlocked = vi.fn();
      const onLocalTrackPublished = vi.fn();
      const onRoomStateChange = vi.fn();

      await cmds.bootstrapVoice.run({
        onStreamResponse: vi.fn(),
        onDataChannelMessage,
        onRemoteAudioTrack,
        onRemoteAudioTrackEnd,
        onRemoteAudioBlocked,
        onLocalTrackPublished,
        onRoomStateChange,
      });
      await flushPromiseChains();

      const wired = transport.connectRoom.mock.calls[0][2];
      wired.onDataChannelMessage("bc-voice", { kind: "transcript" });
      wired.onRemoteAudioTrackSubscribed("audio-el");
      wired.onRemoteAudioTrackUnsubscribed();
      wired.onRemoteAudioBlocked("blocked-el");
      wired.onLocalTrackPublished("stream");
      wired.onRoomStateChange("connected");

      expect(onDataChannelMessage).toHaveBeenCalledWith({ kind: "transcript" });
      expect(onRemoteAudioTrack).toHaveBeenCalledWith("audio-el");
      expect(onRemoteAudioTrackEnd).toHaveBeenCalled();
      expect(onRemoteAudioBlocked).toHaveBeenCalledWith("blocked-el");
      expect(onLocalTrackPublished).toHaveBeenCalledWith("stream");
      expect(onRoomStateChange).toHaveBeenCalledWith("connected");
    });
  });

  describe("conversation request edge cases", () => {
    it("attaches cookies to the payload when stickyConversationSession is true", async () => {
      const { deps } = buildDeps({ sticky: true });
      const cmds = createVoiceCommands(deps);

      await cmds.bootstrapVoice.run({ onStreamResponse: vi.fn() });
      await flushPromiseChains();

      expect(deps.cookieTransfer.cookiesToPayload).toHaveBeenCalledWith(
        expect.anything(),
        "edge.adobedc.net",
      );
    });

    it("short-circuits when the conversation service returns 204", async () => {
      const { deps } = buildDeps({ responseStatus: 204 });
      const cmds = createVoiceCommands(deps);
      const onStreamResponse = vi.fn();

      await cmds.bootstrapVoice.run({ onStreamResponse });
      await flushPromiseChains();

      // 204 means no body to parse, so no payloads are created
      expect(deps.createResponse).not.toHaveBeenCalled();
      expect(onStreamResponse).not.toHaveBeenCalled();
    });

    it("forwards SSE stream errors to onStreamResponse and logs them", async () => {
      const { deps } = buildDeps({
        streamChunks: [new Error("stream broke")],
      });
      const cmds = createVoiceCommands(deps);
      const onStreamResponse = vi.fn();

      await cmds.bootstrapVoice.run({ onStreamResponse });
      await flushPromiseChains();

      expect(deps.logger.error).toHaveBeenCalledWith(
        "Voice stream error",
        expect.any(Error),
      );
      expect(onStreamResponse).toHaveBeenCalledWith({
        error: expect.objectContaining({ message: "stream broke" }),
      });
    });
  });

  describe("error logging", () => {
    it("logs an error when transport.connectRoom rejects after a livekit_session", async () => {
      const voicePayload = {
        type: "livekit_session",
        livekitUrl: "wss://lk",
        token: "tk",
      };
      const { transport, deps } = buildDeps({
        streamChunks: [sseChunk({ type: "session" })],
        voicePayload,
      });
      transport.connectRoom.mockRejectedValue(new Error("connect boom"));

      const cmds = createVoiceCommands(deps);

      await cmds.bootstrapVoice.run({ onStreamResponse: vi.fn() });
      await flushPromiseChains();

      expect(deps.logger.error).toHaveBeenCalledWith(
        "bootstrapVoice: transport.connectRoom failed",
        expect.any(Error),
      );
    });

    it("calls onStreamResponse with the error and rejects when event.finalize throws", async () => {
      const { deps, mockEvent } = buildDeps();
      mockEvent.finalize.mockImplementation(() => {
        throw new Error("finalize boom");
      });
      const cmds = createVoiceCommands(deps);
      const onStreamResponse = vi.fn();

      await expect(
        cmds.bootstrapVoice.run({ onStreamResponse }),
      ).rejects.toThrow("finalize boom");

      expect(onStreamResponse).toHaveBeenCalledWith({
        error: expect.objectContaining({ message: "finalize boom" }),
      });
      // No network request issued — we short-circuited before
      expect(deps.sendConversationServiceRequest).not.toHaveBeenCalled();
    });

    it("logs an error when endVoiceSession's disconnect rejects", async () => {
      const { transport, deps } = buildDeps();
      transport.disconnectRoom.mockRejectedValue(
        new Error("disconnect boom"),
      );

      const cmds = createVoiceCommands(deps);

      await cmds.endVoiceSession.run({ reason: "user_ended" });

      expect(deps.logger.error).toHaveBeenCalledWith(
        "endVoiceSession: disconnect failed",
        expect.any(Error),
      );
    });
  });

  describe("option validators", () => {
    let commands;
    beforeEach(() => {
      commands = createVoiceCommands(buildDeps().deps);
    });

    it("sendTextPrompt requires text and turnId", () => {
      expect(() =>
        commands.sendTextPrompt.optionsValidator({}),
      ).toThrow();
      expect(() =>
        commands.sendTextPrompt.optionsValidator({ text: "hi" }),
      ).toThrow();
      expect(() =>
        commands.sendTextPrompt.optionsValidator({ turnId: "t" }),
      ).toThrow();
      expect(
        commands.sendTextPrompt.optionsValidator({
          text: "hi",
          turnId: "t",
        }),
      ).toEqual({ text: "hi", turnId: "t" });
    });

    it("endVoiceSession defaults reason to 'user_ended'", () => {
      const out = commands.endVoiceSession.optionsValidator({});
      expect(out.reason).toBe("user_ended");
    });

    it("bootstrapVoice tolerates missing callbacks via noop defaults", () => {
      const out = commands.bootstrapVoice.optionsValidator({});
      for (const k of [
        "onStreamResponse",
        "onDataChannelMessage",
        "onRemoteAudioTrack",
        "onRemoteAudioTrackEnd",
        "onRemoteAudioBlocked",
        "onLocalTrackPublished",
        "onRoomStateChange",
      ]) {
        expect(typeof out[k]).toBe("function");
      }
    });

    it("bootstrapVoice defaults publishMic to true", () => {
      const out = commands.bootstrapVoice.optionsValidator({});
      expect(out.publishMic).toBe(true);
    });

    it("bootstrapVoice accepts publishMic: false", () => {
      const out = commands.bootstrapVoice.optionsValidator({
        publishMic: false,
      });
      expect(out.publishMic).toBe(false);
    });
  });
});
