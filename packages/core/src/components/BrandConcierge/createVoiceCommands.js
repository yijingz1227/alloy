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

import { createDataCollectionRequestPayload } from "../../utils/request/index.js";
import createConversationServiceRequest from "./createConversationServiceRequest.js";
import { getPageSurface } from "./utils.js";
import uuid from "../../utils/uuid.js";
import createStreamParser from "./createStreamParser.js";
import createTimeoutWrapper from "./createTimeoutWrapper.js";
import {
  objectOf,
  string,
  callback,
  boolean,
} from "../../utils/validation/index.js";
import { noop } from "../../utils/index.js";

export default ({
  transport,
  eventManager,
  config,
  logger,
  sendConversationServiceRequest,
  buildEndpointUrl,
  cookieTransfer,
  createResponse,
  decodeKndctrCookie,
  lifecycle,
  consent,
  session,
}) => {
  const { edgeDomain, datastreamId, onBeforeEventSend, conversation } = config;

  let activeVoiceCallbacks = null;

  const sendVoiceConversationEvent = (eventData, onStreamResponse) => {
    const payload = createDataCollectionRequestPayload();
    const request = createConversationServiceRequest({
      payload,
      sessionId: session.id,
      voiceEnabled: true,
      region: conversation.region,
    });
    const event = eventManager.createEvent();
    const pageSurface = getPageSurface();
    event.mergeQuery({
      conversation: {
        surfaces: [pageSurface],
        data: eventData,
      },
    });
    const { state } = consent.current();
    event.mergeMeta({ consent: { state } });
    const ecid = decodeKndctrCookie();
    event.mergeXdm({ identityMap: { ECID: [{ id: ecid }] } });

    const url = buildEndpointUrl({ edgeDomain, datastreamId, request });

    return lifecycle.onBeforeEvent({ event }).then(() => {
      try {
        event.finalize(onBeforeEventSend);
      } catch (error) {
        onStreamResponse({ error });
        throw error;
      }
      payload.addEvent(event);
      if (conversation.stickyConversationSession === true) {
        cookieTransfer.cookiesToPayload(payload, edgeDomain);
      }
      return sendConversationServiceRequest({
        requestId: uuid(),
        url,
        request,
        onStreamResponse,
        streamingEnabled: true,
      }).then((response) => {
        if (response.status === 204) return;
        const onStreamResponseCallback = (evt) => {
          if (evt.error) {
            logger.error("Voice stream error", evt.error);
            onStreamResponse({ error: evt.error });
            return;
          }
          const substr = evt.data.replace("data: ", "");
          const responseJson = JSON.parse(substr);
          const resp = createResponse({ content: responseJson });
          cookieTransfer.responseToCookies(resp);
          onStreamResponse(
            resp.getPayloadsByType("brand-concierge:conversation"),
          );
        };
        const timeoutWrapper = createTimeoutWrapper({
          onStreamResponseCallback,
          streamTimeout: conversation.streamTimeout,
        });
        const streamParser = createStreamParser();
        streamParser(response.body, timeoutWrapper);
      });
    });
  };

  const bootstrapVoice = async (options) => {
    const {
      onStreamResponse,
      onDataChannelMessage,
      onRemoteAudioTrack,
      onRemoteAudioTrackEnd,
      onRemoteAudioBlocked,
      onLocalTrackPublished,
      onRoomStateChange,
      features,
      publishMic = true,
    } = options;

    activeVoiceCallbacks = {
      onDataChannelMessage,
      onRemoteAudioTrack,
      onRemoteAudioTrackEnd,
      onRemoteAudioBlocked,
      onLocalTrackPublished,
      onRoomStateChange,
    };

    // When publishMic is true (the default), acquire mic permission before
    // sending the bootstrap event. Denial aborts cleanly — no conversation
    // request, no LiveKit WebSocket. When publishMic is false (listen-only),
    // skip mic permission entirely; the session uses sendTextPrompt for input
    // and receives remote audio for output.
    if (publishMic) {
      try {
        await transport.requestMicPermission();
      } catch (error) {
        logger.error("bootstrapVoice: mic permission denied", error);
        onStreamResponse({ error });
        return undefined;
      }
    }

    const eventData = { type: "livekit-bootstrap", publishMic };
    if (features) {
      eventData.features = features;
    }

    return sendVoiceConversationEvent(eventData, (responseData) => {
      onStreamResponse(responseData);
      try {
        const payloads = Array.isArray(responseData) ? responseData : [];
        for (const p of payloads) {
          const voice = p && p.response && p.response.voice;
          if (
            voice &&
            voice.type === "livekit_session" &&
            voice.livekitUrl &&
            voice.token
          ) {
            logger.info(
              "bootstrapVoice: livekit_session received, connecting transport",
            );
            transport
              .connectRoom(
                voice.livekitUrl,
                voice.token,
                {
                  onDataChannelMessage: (_topic, msg) => {
                    activeVoiceCallbacks?.onDataChannelMessage?.(msg);
                  },
                  onRemoteAudioTrackSubscribed: (element) => {
                    activeVoiceCallbacks?.onRemoteAudioTrack?.(element);
                  },
                  onRemoteAudioTrackUnsubscribed: () => {
                    activeVoiceCallbacks?.onRemoteAudioTrackEnd?.();
                  },
                  onRemoteAudioBlocked: (element) => {
                    activeVoiceCallbacks?.onRemoteAudioBlocked?.(element);
                  },
                  onLocalTrackPublished: (stream) => {
                    activeVoiceCallbacks?.onLocalTrackPublished?.(stream);
                  },
                  onRoomStateChange: (state) => {
                    activeVoiceCallbacks?.onRoomStateChange?.(state);
                  },
                },
                { publishMic },
              )
              .catch((err) => {
                logger.error(
                  "bootstrapVoice: transport.connectRoom failed",
                  err,
                );
              });
            break;
          }
        }
      } catch {
        // non-livekit_session SSE chunk — expected
      }
    });
  };

  const endVoiceSession = (options) => {
    const { reason = "user_ended" } = options;
    activeVoiceCallbacks = null;
    logger.info("endVoiceSession: reason=" + reason);
    return transport.disconnectRoom().catch((err) => {
      logger.error("endVoiceSession: disconnect failed", err);
    });
  };

  const refreshVoiceToken = () => {
    logger.warn("refreshVoiceToken: not yet supported — no-op");
    return Promise.resolve();
  };

  const sendVoiceTurn = () => {
    logger.warn("sendVoiceTurn: not yet supported — no-op");
    return Promise.resolve();
  };

  const sendTextPrompt = (options) => {
    const { text, turnId } = options;
    return transport.sendTextPrompt(turnId, text);
  };

  const requestMicPermission = () => transport.requestMicPermission();

  const muteVoice = () => transport.muteLocalAudio();

  const unmuteVoice = () => transport.unmuteLocalAudio();

  return {
    bootstrapVoice: {
      optionsValidator: (options) =>
        objectOf({
          onStreamResponse: callback().default(noop),
          onDataChannelMessage: callback().default(noop),
          onRemoteAudioTrack: callback().default(noop),
          onRemoteAudioTrackEnd: callback().default(noop),
          onRemoteAudioBlocked: callback().default(noop),
          onLocalTrackPublished: callback().default(noop),
          onRoomStateChange: callback().default(noop),
          publishMic: boolean().default(true),
        })(options),
      run: bootstrapVoice,
    },
    endVoiceSession: {
      optionsValidator: (options) =>
        objectOf({
          reason: string().default("user_ended"),
        })(options),
      run: endVoiceSession,
    },
    refreshVoiceToken: {
      run: refreshVoiceToken,
    },
    sendVoiceTurn: {
      run: sendVoiceTurn,
    },
    sendTextPrompt: {
      optionsValidator: (options) =>
        objectOf({
          text: string().required(),
          turnId: string().required(),
        })(options),
      run: sendTextPrompt,
    },
    requestMicPermission: {
      run: requestMicPermission,
    },
    muteVoice: {
      run: muteVoice,
    },
    unmuteVoice: {
      run: unmuteVoice,
    },
  };
};
