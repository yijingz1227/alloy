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

import {
  Room,
  RoomEvent,
  Track,
  ConnectionState,
  createLocalAudioTrack,
} from "livekit-client";

const TEXT_INPUT_TOPIC = "bc-text-input";

const AUDIO_CAPTURE_DEFAULTS = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

const AUTOPLAY_GESTURE_EVENTS = [
  "click",
  "touchstart",
  "pointerdown",
  "keydown",
];
const DISCONNECT_TIMEOUT_MS = 3000;

export default ({ logger }) => {
  let room = null;
  let localTrack = null;
  let preAcquiredTrack = null;
  let micPermissionPromise = null;
  let callbacks = null;
  let remoteAudioElement = null;
  let pendingAutoplayCleanup = null;

  const requestMicPermission = async () => {
    if (preAcquiredTrack) {
      logger.info("voiceTransport: mic permission already acquired");
      return undefined;
    }
    if (micPermissionPromise) {
      logger.info("voiceTransport: mic permission request already in flight");
      return micPermissionPromise;
    }

    // createLocalAudioTrack() pops the browser permission dialog immediately on
    // the user gesture and resolves as soon as permission is granted — it does
    // NOT wait for a room connection, so awaiting it (in bootstrapVoice) can't
    // deadlock against connect. We then start the pre-connect buffer on the
    // track so speech captured before the room connects + the agent subscribes
    // is recorded locally and flushed once the track is published (see
    // connectRoom). We deliberately avoid setMicrophoneEnabled(preConnectBuffer)
    // here because it couples capture with publishing, and publishing blocks on
    // the (not-yet-connected) engine until a 15s timeout.
    logger.info("voiceTransport: requesting mic permission (pre-acquire)");
    const t0 = performance.now();
    micPermissionPromise = createLocalAudioTrack(AUDIO_CAPTURE_DEFAULTS)
      .then((track) => {
        preAcquiredTrack = track;
        // @internal API (livekit-client is pinned at 2.18.1): begins recording
        // the mic into an in-memory buffer that publishTrack() flushes to the
        // agent over the lk.agent.pre-connect-audio-buffer byte stream. Buffer
        // auto-stops after 10s if the track is never published.
        track.startPreConnectBuffer();
        logger.info(
          `voiceTransport: mic permission granted, pre-connect buffer started, elapsed=${(performance.now() - t0).toFixed(1)}ms`,
        );
      })
      .catch((err) => {
        logger.warn(
          `voiceTransport: mic permission failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      })
      .finally(() => {
        micPermissionPromise = null;
      });

    return micPermissionPromise;
  };

  const clearPendingAutoplay = () => {
    if (pendingAutoplayCleanup) {
      pendingAutoplayCleanup();
      pendingAutoplayCleanup = null;
    }
  };

  const disconnectRoom = async () => {
    logger.info("voiceTransport: disconnecting room");

    // Each local-resource cleanup is independently guarded so a failure in one
    // step (e.g. a stale audio element, a buggy track.stop) can't prevent the
    // remaining steps or the room.disconnect() below from running. References
    // are nulled regardless of success so we don't try to reuse broken handles.

    clearPendingAutoplay();

    if (remoteAudioElement) {
      try {
        remoteAudioElement.pause();
        remoteAudioElement.remove();
      } catch (err) {
        logger.warn(
          `voiceTransport: remote audio element cleanup failed: ${err}`,
        );
      }
      remoteAudioElement = null;
    }

    if (preAcquiredTrack) {
      try {
        preAcquiredTrack.stop();
      } catch (err) {
        logger.warn(
          `voiceTransport: pre-acquired mic track stop failed: ${err}`,
        );
      }
      preAcquiredTrack = null;
    }

    if (localTrack) {
      try {
        localTrack.stop();
      } catch (err) {
        logger.warn(`voiceTransport: local audio track stop failed: ${err}`);
      }
      localTrack = null;
    }

    if (room) {
      let timeoutId;
      await Promise.race([
        room.disconnect().catch((err) => {
          logger.warn(`voiceTransport: room.disconnect() rejected: ${err}`);
        }),
        new Promise((resolve) => {
          timeoutId = setTimeout(() => {
            logger.warn(
              `voiceTransport: room.disconnect() timed out after ${DISCONNECT_TIMEOUT_MS}ms — forcing local teardown`,
            );
            resolve();
          }, DISCONNECT_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timeoutId);
      room = null;
    }

    callbacks?.onRoomStateChange("disconnected");
    callbacks = null;
  };

  const wireRoomEvents = (r) => {
    r.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
      if (!topic) return;
      try {
        const text = new TextDecoder("utf-8").decode(payload);
        const msg = JSON.parse(text);
        callbacks?.onDataChannelMessage(topic, msg);
      } catch {
        logger.warn(
          `voiceTransport: failed to parse data channel message — topic=${topic}, bytes=${payload.byteLength}`,
        );
      }
    });

    r.on(RoomEvent.TrackSubscribed, (track) => {
      if (!track || track.kind !== Track.Kind.Audio) return;

      logger.info(
        `voiceTransport: remote audio track subscribed — sid=${track.sid}`,
      );

      const element = track.attach();
      element.autoplay = true;
      element.style.display = "none";
      document.body.appendChild(element);
      remoteAudioElement = element;

      element.play().catch(() => {
        logger.info(
          "voiceTransport: remote audio autoplay blocked — registering gesture fallback and notifying onRemoteAudioBlocked",
        );

        const resume = () => {
          clearPendingAutoplay();
          element.play().catch(() => {});
        };

        for (const evt of AUTOPLAY_GESTURE_EVENTS) {
          document.addEventListener(evt, resume, { capture: true });
        }
        pendingAutoplayCleanup = () => {
          for (const evt of AUTOPLAY_GESTURE_EVENTS) {
            document.removeEventListener(evt, resume, { capture: true });
          }
        };

        callbacks?.onRemoteAudioBlocked?.(element);
      });

      callbacks?.onRemoteAudioTrackSubscribed(element);
    });

    r.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (!track || track.kind !== Track.Kind.Audio) return;

      logger.info("voiceTransport: remote audio track unsubscribed");

      clearPendingAutoplay();

      if (remoteAudioElement) {
        remoteAudioElement.pause();
        remoteAudioElement.remove();
        remoteAudioElement = null;
      }

      callbacks?.onRemoteAudioTrackUnsubscribed();
    });

    r.on(RoomEvent.ConnectionStateChanged, (state) => {
      let mappedState;
      switch (state) {
        case ConnectionState.Connected:
          mappedState = "connected";
          break;
        case ConnectionState.Reconnecting:
          mappedState = "reconnecting";
          break;
        case ConnectionState.Disconnected:
          mappedState = "disconnected";
          break;
        default:
          mappedState = null;
          break;
      }
      logger.info(
        `voiceTransport: room state changed — ${state} → mapped=${mappedState ?? "(ignored)"}`,
      );
      if (mappedState) {
        callbacks?.onRoomStateChange(mappedState);
      }
    });

    r.on(RoomEvent.Disconnected, (reason) => {
      logger.info(
        `voiceTransport: room disconnected — reason=${String(reason ?? "unknown")}`,
      );
      callbacks?.onRoomStateChange("disconnected");
    });
  };

  const connectRoom = async (url, token, cbs, { publishMic = true } = {}) => {
    // When publishMic is true (the default), the caller must have already
    // resolved requestMicPermission() — bootstrapVoice does this automatically.
    // Failing loud here prevents opening a LiveKit WebSocket for a session
    // that has no mic to publish.
    //
    // When publishMic is false (text-input + listen-only mode), no mic is
    // required: the room is opened for receiving remote audio and exchanging
    // data-channel messages (sendTextPrompt). No local track is created or
    // published.
    if (publishMic && !preAcquiredTrack) {
      throw new Error(
        "connectRoom with publishMic=true requires a pre-acquired mic track — " +
          "call requestMicPermission() first, or pass { publishMic: false } for listen-only.",
      );
    }

    // Stash the track to publish BEFORE the implicit reconnect-time
    // disconnectRoom() runs — disconnectRoom releases preAcquiredTrack as part
    // of normal teardown, which would otherwise discard the mic we just
    // verified above.
    const trackToPublish = publishMic ? preAcquiredTrack : null;
    preAcquiredTrack = null;

    if (room) {
      logger.info(
        "voiceTransport: disconnecting existing room before reconnecting",
      );
      await disconnectRoom();
    }

    callbacks = cbs;

    if (trackToPublish) {
      logger.info("voiceTransport: using pre-acquired mic track");
      localTrack = trackToPublish;
    }

    room = new Room();
    wireRoomEvents(room);

    const t0 = performance.now();
    logger.info(
      `voiceTransport: connecting — url=${url}, token=${token.substring(0, 8)}…`,
    );

    await room.connect(url, token);

    logger.info(
      `voiceTransport: room connected — name=${room.name}, sid=${room.localParticipant.sid}, elapsed=${(performance.now() - t0).toFixed(1)}ms`,
    );

    if (localTrack) {
      // Publishing a track whose pre-connect buffer is active (started in
      // requestMicPermission) makes livekit-client flush the buffered audio to
      // the agent over the lk.agent.pre-connect-audio-buffer byte stream, so
      // speech captured before connect isn't lost.
      await room.localParticipant.publishTrack(localTrack);
      logger.info(
        "voiceTransport: local audio track published, pre-connect buffer flushed",
      );
      const stream = localTrack.mediaStream;
      if (stream) {
        callbacks.onLocalTrackPublished(stream);
      }
    } else {
      logger.info(
        "voiceTransport: connected in listen-only mode — no local audio published",
      );
    }

    callbacks.onRoomStateChange("connected");
  };

  const isConnected = () => room?.state === ConnectionState.Connected;

  const muteLocalAudio = async () => {
    if (!localTrack) {
      logger.warn("voiceTransport: muteLocalAudio — no local track");
      return;
    }
    await localTrack.mute();
    logger.info("voiceTransport: local audio muted");
  };

  const unmuteLocalAudio = async () => {
    if (!localTrack) {
      logger.warn("voiceTransport: unmuteLocalAudio — no local track");
      return;
    }
    await localTrack.unmute();
    logger.info("voiceTransport: local audio unmuted");
  };

  const sendTextPrompt = async (turnId, text) => {
    if (!room?.localParticipant) {
      throw new Error("Cannot send text prompt — not connected to room");
    }

    const payload = JSON.stringify({
      type: "text_prompt",
      turn_id: turnId,
      text,
    });
    const encoded = new TextEncoder().encode(payload);

    await room.localParticipant.publishData(encoded, {
      topic: TEXT_INPUT_TOPIC,
      reliable: true,
    });

    logger.info(
      `voiceTransport: text prompt sent — turnId=${turnId}, textLen=${text.length}`,
    );
  };

  return {
    requestMicPermission,
    connectRoom,
    disconnectRoom,
    isConnected,
    muteLocalAudio,
    unmuteLocalAudio,
    sendTextPrompt,
  };
};
