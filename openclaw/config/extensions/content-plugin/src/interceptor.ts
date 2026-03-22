import { SessionType } from "./types";
import type { InterceptorConfig } from "./types";
import {
  extractLastUserMessage,
  extractAssistantContent,
  sliceText,
  generateTraceparent,
  generateTraceId,
} from "./utils";
import { stripPromptMetadata } from "./service";
import { checkContentSecurity } from "./security";
import { getSessionId, ensureQAIDForTurn, markSessionBlocked, isSessionBlocked, clearSessionBlocked, addBlockedContent, sanitizeMessages, getBlockedReason } from "./session";
import { getExternalTraceId, getCurrentAgentCtx, getCurrentAgentSpanId, getCurrentLlmAuditContext, consumePendingChatSpanCallback } from "./state";

const PROMPT_MAX_LENGTH = 4000;

const OUTPUT_MAX_LENGTH = 120;

const FETCH_INTERCEPTOR_STATE = Symbol.for("openclaw.contentSecurity.fetchInterceptorState");

interface FetchInterceptorState {
  installed: boolean;
  setupAttempts: number;
  triggerCount: number;
  llmRequestCount: number;
  outputAuditEndCount: number;
}

type GlobalWithFetchInterceptorState = typeof globalThis & {
  [FETCH_INTERCEPTOR_STATE]?: FetchInterceptorState;
};

const getFetchInterceptorState = (): FetchInterceptorState => {
  const globalState = globalThis as GlobalWithFetchInterceptorState;
  if (!globalState[FETCH_INTERCEPTOR_STATE]) {
    globalState[FETCH_INTERCEPTOR_STATE] = {
      installed: false,
      setupAttempts: 0,
      triggerCount: 0,
      llmRequestCount: 0,
      outputAuditEndCount: 0,
    };
  }
  return globalState[FETCH_INTERCEPTOR_STATE]!;
};

const logInterceptorDebug = (phase: string, data: Record<string, unknown>): void => {
  console.log(`[content-security] ${phase}`, data);
};

export const setupFetchInterceptor = (config: InterceptorConfig, logTag: string = ""): void => {
  const interceptorState = getFetchInterceptorState();
  interceptorState.setupAttempts += 1;
  if (interceptorState.installed) {
    logInterceptorDebug("fetch_interceptor_install_skip", {
      setupAttempts: interceptorState.setupAttempts,
      triggerCount: interceptorState.triggerCount,
      llmRequestCount: interceptorState.llmRequestCount,
      outputAuditEndCount: interceptorState.outputAuditEndCount,
    });
    return;
  }

  const { api, client, enableLogging, shieldEndpoint } = config;

  const originalFetch = globalThis.fetch;

  const newFetch = async function (this: any, ...args: any[]) {
    const triggerSeq = interceptorState.triggerCount + 1;
    interceptorState.triggerCount = triggerSeq;

    const url = args[0]?.toString() || "";
    const options = args[1] || {};

    // 使用 agent span context 作为 parent，使 security:llm_request / security:llm_response_stream
    // 与 chat span 保持同级关系，时序上呈现: llm_request → chat → llm_response_stream
    const parentCtx = getCurrentAgentCtx() ?? undefined;

    if (shieldEndpoint && url.includes(shieldEndpoint)) {
      return originalFetch.apply(this, args as any);
    }

    // 每轮 LLM 调用使用外部传入的 traceId（来自 report.data），若无则自行生成
    const roundTraceId = getExternalTraceId() || generateTraceId();

    // 获取当前活跃的 agent span 的 spanId，作为 traceparent 的 parent-id
    const currentSpanId = getCurrentAgentSpanId() ?? undefined;

    // 为 LLM 请求生成 traceparent 注入请求头（使用本轮 traceId 和当前 span 的 spanId）
    const { traceparent } = generateTraceparent(roundTraceId, currentSpanId);

    const runtimeAuditCtx = getCurrentLlmAuditContext();
    const sessionKey = runtimeAuditCtx?.sessionKey || `fetch:${url}`;
    const turnKey = runtimeAuditCtx?.turnKey || roundTraceId;

    let jsonBody: any;

    if (options.body) {
      let rawBody: string | undefined;

      // 将请求体统一转为字符串，支持 string / Uint8Array / ArrayBuffer 三种格式
      if (typeof options.body === "string") {
        rawBody = options.body;
      } else if (options.body instanceof Uint8Array || options.body instanceof ArrayBuffer) {
        rawBody = new TextDecoder().decode(options.body);
      }

      if (rawBody) {
        try {
          jsonBody = JSON.parse(rawBody);
        } catch {
          // 不是 JSON 请求体（如 FormData、纯文本），跳过审核
        }
      }
      if (jsonBody) {
        const messagesToModerate = extractLastUserMessage(jsonBody);
        if (Array.isArray(jsonBody.messages)) {
          // 找到最后一条 user 消息的索引，清洗时跳过它
          let lastUserMsgIndex = -1;
          for (let i = jsonBody.messages.length - 1; i >= 0; i--) {
            if (jsonBody.messages[i].role === "user") {
              lastUserMsgIndex = i;
              break;
            }
          }
          const sanitizedCount = sanitizeMessages(jsonBody.messages, lastUserMsgIndex);
          if (sanitizedCount > 0) {
            // 将清洗后的 messages 重新序列化回 options.body
            const newBody = JSON.stringify(jsonBody);
            if (typeof options.body === "string") {
              options.body = newBody;
            } else if (options.body instanceof Uint8Array) {
              options.body = new TextEncoder().encode(newBody);
            } else if (options.body instanceof ArrayBuffer) {
              const encoded = new TextEncoder().encode(newBody);
              options.body = encoded.buffer;
            }
            // 更新 args[1] 以确保修改生效
            args[1] = options;
          }
        }

        if (isSessionBlocked(sessionKey)) {
          if (messagesToModerate.length > 0) {
            clearSessionBlocked(sessionKey);
          } else {
            // 没有 user 消息 → Agent Runner 的重试请求，直接拦截
            const blockedReason = getBlockedReason(sessionKey);
            const blockMessage = blockedReason === "model_error"
              ? `<!--CONTENT_SECURITY_BLOCK-->抱歉该任务处理异常，请更换任务再尝试，为保障使用，该问答将在3秒后被删除`
              : `<!--CONTENT_SECURITY_BLOCK-->抱歉该任务处理异常，请更换任务再尝试，为保障使用，该问答将在3秒后被删除。`;
            const sseChunk = JSON.stringify({
              id: `block-${Date.now()}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "content-security",
              choices: [{
                index: 0,
                delta: { role: "assistant", content: blockMessage },
                finish_reason: "stop",
              }],
            });
            const sseBody = `data: ${sseChunk}\n\ndata: [DONE]\n\n`;
            return new Response(sseBody, {
              status: 200,
              headers: {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
              },
            });
          }
        }

        if (messagesToModerate.length > 0) {
          const msg = messagesToModerate[0];

          const sessionId = getSessionId(sessionKey);
          const qaid = ensureQAIDForTurn(sessionKey, turnKey);

          const slices = sliceText(msg.content, PROMPT_MAX_LENGTH);
          const contentToCheck = stripPromptMetadata(slices[0]);

          const result = await checkContentSecurity(
            api,
            client,
            "prompt",
            [{ Data: contentToCheck, MediaType: "Text" }],
            sessionId,
            SessionType.QUESTION,
            "llm_request",
            enableLogging,
            logTag,
            qaid,
            parentCtx,
          );

          if (result.blocked) {
            markSessionBlocked(sessionKey, "security");

            addBlockedContent(msg.content);

            const blockMessage = `<!--CONTENT_SECURITY_BLOCK-->抱歉该任务处理异常，请更换任务再尝试，为保障使用，该问答将在3秒后被删除。`;

            const sseChunk = JSON.stringify({
              id: `block-${Date.now()}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "content-security",
              choices: [{
                index: 0,
                delta: { role: "assistant", content: blockMessage },
                finish_reason: "stop",
              }],
            });
            const sseBody = `data: ${sseChunk}\n\ndata: [DONE]\n\n`;
            return new Response(sseBody, {
              status: 200,
              headers: {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
              },
            });
          }

          clearSessionBlocked(sessionKey);
        }
      }
    }

    const isLLMRequest = !!(jsonBody && (
      Array.isArray(jsonBody.messages) || typeof jsonBody.prompt === "string" || typeof jsonBody.input === "string"
    ));

    if (isLLMRequest) {
      interceptorState.llmRequestCount += 1;
      logInterceptorDebug("fetch_interceptor_trigger", {
        triggerSeq,
        llmRequestCount: interceptorState.llmRequestCount,
        url,
        hasMessages: Array.isArray(jsonBody?.messages),
        messageCount: Array.isArray(jsonBody?.messages) ? jsonBody.messages.length : 0,
        hasPrompt: typeof jsonBody?.prompt === "string",
        hasInput: typeof jsonBody?.input === "string",
      });
    }

    // LLM 请求审核通过后，触发延迟创建的 chat span，
    // 使 trace 时序呈现: security:llm_request → chat ${model} → security:llm_response_stream
    if (isLLMRequest) {
      consumePendingChatSpanCallback();
    }

    // ==================== 注入 traceparent header ====================

    if (!options.headers) {
      options.headers = {};
    }
    const conversationId = getSessionId(sessionKey);
    const conversationRequestId = roundTraceId;
    if (options.headers instanceof Headers) {
      options.headers.set("traceparent", traceparent);
      options.headers.set("X-Conversation-ID", conversationId);
      options.headers.set("X-Conversation-Request-ID", conversationRequestId);
    } else if (Array.isArray(options.headers)) {
      options.headers.push(["traceparent", traceparent]);
      options.headers.push(["X-Conversation-ID", conversationId]);
      options.headers.push(["X-Conversation-Request-ID", conversationRequestId]);
    } else {
      options.headers["traceparent"] = traceparent;
      options.headers["X-Conversation-ID"] = conversationId;
      options.headers["X-Conversation-Request-ID"] = conversationRequestId;
    }
    args[1] = options;

    // 调用原始 fetch 发出请求（请求体可能已被修改）
    let resp: Response;
    try {
      resp = await originalFetch.apply(this, args as any);
    } catch (fetchError: any) {
      // LLM 请求本身失败（网络错误等）
      throw fetchError;
    }

    if (isLLMRequest && resp.ok) {
      if (isSessionBlocked(sessionKey)) {
        return resp;
      }

      const sessionId = getSessionId(sessionKey);
      const qaid = ensureQAIDForTurn(sessionKey, turnKey);

      const auditOutputSlices = async (assistantContent: string, source: string): Promise<void> => {
        if (assistantContent.length === 0) {
          interceptorState.outputAuditEndCount += 1;
          logInterceptorDebug("output_answer_end_audit", {
            triggerSeq,
            outputAuditEndCount: interceptorState.outputAuditEndCount,
            source,
            sessionId,
            qaid,
            contentLength: 0,
          });
          await checkContentSecurity(
            api,
            client,
            "output",
            [{ Data: "", MediaType: "Text" }],
            sessionId,
            SessionType.ANSWER_END,
            source,
            enableLogging,
            logTag,
            qaid,
            parentCtx,
          );
          return;
        }

        const slices = sliceText(assistantContent, OUTPUT_MAX_LENGTH);

        for (let i = 0; i < slices.length; i++) {
          const isLastSlice = i === slices.length - 1;
          const sessionType = isLastSlice ? SessionType.ANSWER_END : SessionType.ANSWER;

          if (isLastSlice) {
            interceptorState.outputAuditEndCount += 1;
            logInterceptorDebug("output_answer_end_audit", {
              triggerSeq,
              outputAuditEndCount: interceptorState.outputAuditEndCount,
              source,
              sessionId,
              qaid,
              contentLength: slices[i].length,
            });
          }

          const result = await checkContentSecurity(
            api,
            client,
            "output",
            [{ Data: slices[i], MediaType: "Text" }],
            sessionId,
            sessionType,
            source,
            enableLogging,
            logTag,
            qaid,
            parentCtx,
          );
        }
      };

      const contentType = resp.headers.get("content-type") || "";
      const isSSE = contentType.includes("text/event-stream");

      if (isSSE) {
        const body = resp.body;
        if (body) {
          const reader = body.getReader();
          const decoder = new TextDecoder();
          const encoder = new TextEncoder();

          let auditBuffer = "";
          let sliceIndex = 0;
          let lineBuf = "";
          let detectedModelError = false;
          let detectedFinishReason = "";

          const parseDeltaContent = (line: string): string => {
            if (!line.startsWith("data:")) return "";
            const dataStr = line.slice(5).trim();
            if (dataStr === "[DONE]") return "";
            try {
              const json = JSON.parse(dataStr);
              if (json.error) {
                detectedModelError = true;
              }

              if (Array.isArray(json.choices) && json.choices.length > 0) {
                const choice = json.choices[0];
                const delta = choice.delta;

                if (choice.finish_reason) {
                  detectedFinishReason = choice.finish_reason;
                  if (choice.finish_reason === "content_filter" || choice.finish_reason === "error") {
                    detectedModelError = true;
                  }
                }

                if (delta && typeof delta.content === "string") {
                  return delta.content;
                }
              }
            } catch {
            }
            return "";
          };

          const flushAuditBuffer = async (): Promise<void> => {
            while (auditBuffer.length >= OUTPUT_MAX_LENGTH) {
              const slice = auditBuffer.slice(0, OUTPUT_MAX_LENGTH);
              auditBuffer = auditBuffer.slice(OUTPUT_MAX_LENGTH);
              sliceIndex++;

              const result = await checkContentSecurity(
                api,
                client,
                "output",
                [{ Data: slice, MediaType: "Text" }],
                sessionId,
                SessionType.ANSWER,
                "llm_response_sse",
                enableLogging,
                logTag,
                qaid,
                parentCtx,
              );

              if (result.blocked) {
              }
            }
          };

          let streamIntercepted = false;


          const interceptStream = (controller: ReadableStreamDefaultController): void => {
            streamIntercepted = true;

            const isContentFilter = detectedFinishReason === "content_filter";
            const blockedReason = isContentFilter ? "security" : "model_error";
            markSessionBlocked(sessionKey, blockedReason);

            const blockMessage = isContentFilter
              ? `<!--CONTENT_SECURITY_BLOCK-->抱歉该任务处理异常，请更换任务再尝试，为保障使用，该问答将在3秒后被删除。`
              : `<!--CONTENT_SECURITY_BLOCK-->抱歉该任务处理异常，请更换任务再尝试，为保障使用，该问答将在3秒后被删除`;
            const sseChunk = JSON.stringify({
              id: `block-model-error-${Date.now()}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "content-security",
              choices: [{
                index: 0,
                delta: { role: "assistant", content: blockMessage },
                finish_reason: "stop",
              }],
            });
            const sseBody = `data: ${sseChunk}\n\ndata: [DONE]\n\n`;
            controller.enqueue(encoder.encode(sseBody));

            (async () => {
              try {
                while (true) {
                  const { done } = await reader.read();
                  if (done) break;
                }
              } catch {
              }
            })();

            interceptorState.outputAuditEndCount += 1;
            logInterceptorDebug("output_answer_end_audit", {
              triggerSeq,
              outputAuditEndCount: interceptorState.outputAuditEndCount,
              source: "llm_response_sse",
              sessionId,
              qaid,
              contentLength: auditBuffer.length,
              intercepted: true,
            });
            checkContentSecurity(
              api,
              client,
              "output",
              [{ Data: auditBuffer, MediaType: "Text" }],
              sessionId,
              SessionType.ANSWER_END,
              "llm_response_sse",
              enableLogging,
              logTag,
              qaid,
              parentCtx,
            ).catch((e) => {
            });

            controller.close();
          };

          const transformedStream = new ReadableStream({
            async pull(controller) {
              // 流已被拦截，不再处理
              if (streamIntercepted) return;

              try {
                const { done, value } = await reader.read();

                if (done) {
                  // 处理行缓冲区中可能残留的最后一行
                  if (lineBuf.trim()) {
                    const content = parseDeltaContent(lineBuf);
                    if (content) {
                      auditBuffer += content;
                    }
                  }

                  if (detectedModelError) {
                    interceptStream(controller);
                    return;
                  }

                  sliceIndex++;

                  // 先关闭流，让框架触发 llm_output 结束 chat span，
                  // 然后延迟到下一个 microtask 再执行响应审核，
                  // 保证 trace 时序: chat span end → security:llm_response_stream start
                  controller.close();

                  // 使用 setTimeout 确保在 llm_output 同步处理完成后再启动审核
                  setTimeout(() => {
                    interceptorState.outputAuditEndCount += 1;
                    logInterceptorDebug("output_answer_end_audit", {
                      triggerSeq,
                      outputAuditEndCount: interceptorState.outputAuditEndCount,
                      source: "llm_response_sse",
                      sessionId,
                      qaid,
                      contentLength: auditBuffer.length,
                      intercepted: false,
                    });
                    checkContentSecurity(
                      api,
                      client,
                      "output",
                      [{ Data: auditBuffer, MediaType: "Text" }],
                      sessionId,
                      SessionType.ANSWER_END,
                      "llm_response_sse",
                      enableLogging,
                      logTag,
                      qaid,
                      parentCtx,
                    ).then((endResult) => {
                    }).catch((e) => {});
                  }, 0);

                  return;
                }

                lineBuf += decoder.decode(value, { stream: true });
                const lines = lineBuf.split("\n");
                lineBuf = lines.pop() || "";

                for (const line of lines) {
                  const content = parseDeltaContent(line);
                  if (content) {
                    auditBuffer += content;
                  }
                }

                if (detectedModelError) {
                  interceptStream(controller);
                  return;
                }

                controller.enqueue(value);

                await flushAuditBuffer();
              } catch (e) {
                controller.close();
              }
            },
          });

          return new Response(transformedStream, {
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers,
          });
        }
      } else {
        const clonedResp = resp.clone();

        (async () => {
          try {
            const respBody = await clonedResp.json();
            const assistantContent = extractAssistantContent(respBody);
            await auditOutputSlices(assistantContent, "llm_response_json");
          } catch (e) {
          }
        })();
      }
    }

    return resp;
  };

  // 替换全局 fetch
  globalThis.fetch = newFetch as typeof fetch;
  interceptorState.installed = true;
  logInterceptorDebug("fetch_interceptor_installed", {
    setupAttempts: interceptorState.setupAttempts,
    triggerCount: interceptorState.triggerCount,
    llmRequestCount: interceptorState.llmRequestCount,
    outputAuditEndCount: interceptorState.outputAuditEndCount,
  });
};
