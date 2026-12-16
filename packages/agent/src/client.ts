import {
    ChatCompletionHistoryTurn,
    type ClientInferenceOptions,
    type InferenceCallbacks,
    type InferenceResult,
    type LmProvider,
    type LmProviderParams,
    type ModelInfo,
    type OnLoadProgress,
    type PerformanceMetrics,
    type PromptProcessingInProgressStats,
    type PromptProcessingProgress,
    type ToolCallSpec,
    type ToolSpec,
    type VerbosityOptions,
} from "@agent-smith/types";
import { createParser } from 'eventsource-parser';
import type {
    ChatCompletionContentPart,
    ChatCompletionContentPartText,
    ChatCompletionCreateParamsNonStreaming,
    ChatCompletionCreateParamsStreaming,
    ChatCompletionMessageFunctionToolCall,
    ChatCompletionMessageToolCall,
    ChatCompletionRole,
    ChatCompletionTool
} from "openai/resources/index.js";
import { useApi } from "restmix";
import { buildMessagesHistory } from "./history/build.js";
import { displayMessagesHistory } from "./history/display.js";
import { calcPromptProcessingProgress } from "./stats.js";
import { convertToolCallSpec, generateId } from './tools.js';
import { formatLimitTxt } from "./utils.js";

/** Per-inference state registry.
 * Kept outside the class structure (WeakMap keyed by instance) so that the public
 * surface of `Lm` stays structurally compatible with `LmProvider` — `agent.ts`
 * types its field as the concrete `Lm` and assigns an `LmProvider` to it.
 */
let runSeq = 0;
const activeRunsByLm = new WeakMap<Lm, Map<number, { agentName: string; controller: AbortController }>>();

class Lm implements LmProvider {
    name: string;
    api: ReturnType<typeof useApi>;
    onToken?: (t: string, from: string) => void;
    onThinkingToken?: (t: string, from: string) => void;
    onToolCallToken?: (t: string, from: string) => void;
    onStartThinking?: (from: string) => void;
    onEndThinking?: (from: string) => void;
    onStartEmit?: (data: PromptProcessingInProgressStats, from: string) => void;
    onEndEmit?: (result: InferenceResult, from: string) => void;
    onError?: (err: any, from: string) => void;
    onToolCallInProgress?: (tc: Array<ToolCallSpec>, from: string) => void;
    onPromptProcessingProgress?: (progress: PromptProcessingInProgressStats, from: string) => void;
    // state
    model = "";
    models = new Array<ModelInfo>();
    /**
     * @deprecated use `abort(agentName?)`. Compatibility shim kept for the
     * `LmProvider` interface: returns the controller of the most recent active
     * run, or an inert controller when no run is active.
     */
    get abortController(): AbortController {
        const runs = activeRunsByLm.get(this);
        const latest = runs ? [...runs.values()].pop() : undefined;
        return latest?.controller ?? new AbortController();
    }
    apiKey: string;
    serverUrl: string;
    tools: Record<string, ToolSpec> = {};

    /**
 * Creates a new instance of the OpenaiCompatibleProvider.
 *
 * @param {LmProviderParams} params - Configuration parameters for initializing the provider.
 */
    constructor(params: LmProviderParams) {
        this.name = params.name;
        this.onToken = params.onToken;
        this.onThinkingToken = params.onThinkingToken;
        this.onStartEmit = params.onStartEmit;
        this.onEndEmit = params.onEndEmit;
        this.onStartThinking = params.onStartThinking;
        this.onEndThinking = params.onEndThinking;
        this.onError = params.onError;
        this.onToolCallInProgress = params.onToolCallInProgress;
        this.onPromptProcessingProgress = params.onPromptProcessingProgress;
        this.apiKey = params.apiKey ?? "";
        this.serverUrl = params.serverUrl;
        this.api = useApi({
            serverUrl: params.serverUrl,
            credentials: "omit",
        });
        this.api.addHeader('Content-Type', 'application/json')
        if (this.apiKey.length > 0) {
            this.api.addHeader("Authorization", `Bearer ${this.apiKey}`);
        }
    }

    async modelsInfo(): Promise<Array<ModelInfo>> {
        const baseUrl = this.serverUrl.replace("/v1", "");
        // use llama.cpp's /models endpoint
        let api = useApi({
            serverUrl: baseUrl,
            credentials: "omit",
        });
        api.addHeader('Content-Type', 'application/json')
        if (this.apiKey.length > 0) {
            api.addHeader("Authorization", `Bearer ${this.apiKey}`);
        }
        const res = await api.get<Record<string, any>>("/models");
        const ms = new Array<ModelInfo>();
        if (res.ok) {
            //console.dir(res.data.data, { depth: 3 });            
            res.data.data.forEach((m: Record<string, any>) => {
                //console.log("M", m.id);
                let prevArg = "";
                let ctx = 0;
                let hasVision = false;
                for (const a of m.status.args) {
                    //console.log("A", a);
                    if (prevArg == "--ctx-size") {
                        ctx = parseInt(a);
                    }
                    if (a == "--mmproj") {
                        hasVision = true
                    }
                    prevArg = a;
                }
                ms.push({ id: m.id, status: m.status.value, ctx: ctx, hasVision: hasVision });
            })
        }
        return ms
    }

    async modelInfo(): Promise<ModelInfo> {
        console.warn("Not implemented for this provider")
        return { id: "", status: "", ctx: -1, hasVision: false }
    }

    /**
   * Use a specified model for inferences.
   *
   * @param {string} name - The name of the model to load.
   * @param {number | undefined} [ctx] - The optional context window length, defaults to the model ctx.
   * @returns {Promise<void>}
   */
    async loadModel(name: string, ctx?: number, urls?: string | string[], onLoadProgress?: OnLoadProgress): Promise<void> {
        this.model = name
    }

    /**
  * Unloads a specified model
  *
  * @param {string} name - The name of the model to unload.
  * @returns {Promise<void>}
  */
    async unloadModel(name: string): Promise<void> {
        throw new Error("Not implemented for this provider");
    }

    async tokenize(text: string): Promise<Array<number>> {
        const tokens = new Array<number>();
        const res = await this.api.post<{ tokens: Array<number> }>("/tokenize", { content: text });
        if (res.ok) {
            tokens.push(...res.data.tokens)
        } else {
            throw new Error(`Error ${res.status} tokenizing text ${res.text}`);
        }
        return tokens
    }

    async detokenize(tokens: Array<number>): Promise<string> {
        let text = "";
        const res = await this.api.post<string>("/tokenize", { tokens: tokens });
        if (res.ok) {
            text = res.text
        } else {
            throw new Error(`Error ${res.status} detokenizing text ${res.text}`);
        }
        return text
    }

    /**
     * Makes an inference based on the provided prompt and parameters.
     *
     * @param {string} prompt - The input text to base the inference on.
     * @param {InferenceParams} params - Parameters for customizing the inference behavior.
     * @returns {Promise<InferenceResult>} - The result of the inference.
     */
    async infer(
        prompt: string,
        options: ClientInferenceOptions = {},
    ): Promise<InferenceResult> {
        const events: InferenceCallbacks = {
            onStartThinking: options?.onStartThinking ?? this.onStartThinking,
            onEndThinking: options?.onEndThinking ?? this.onEndThinking,
            onToolCallToken: options?.onToolCallToken ?? this.onToolCallToken,
            onToken: options?.onToken ?? this.onToken,
            onThinkingToken: options?.onThinkingToken ?? this.onThinkingToken,
            onStartEmit: options?.onStartEmit ?? this.onStartEmit,
            onEndEmit: options?.onEndEmit ?? this.onEndEmit,
            onError: options?.onError ?? this.onError,
            onToolCallInProgress: options?.onToolCallInProgress ?? this.onToolCallInProgress,
            onPromptProcessingProgress: options?.onPromptProcessingProgress ?? this.onPromptProcessingProgress,
        };
        //console.log("CLIENT EVENTS", events);
        //console.log("CLIENT OPTS", options);
        //console.dir(options?.history ?? [], { depth: 5 })
        const localOptions = Object.assign({}, options);
        const verbosity: VerbosityOptions = localOptions?.verbosity ?? { events: true, history: localOptions?.debug ?? false };
        const runId = ++runSeq;
        const runAgentName = localOptions?.agentName ?? this.name;
        const runController = new AbortController();
        let runs = activeRunsByLm.get(this);
        if (!runs) {
            runs = new Map();
            activeRunsByLm.set(this, runs);
        }
        runs.set(runId, { agentName: runAgentName, controller: runController });
        try {
            const params = localOptions?.params ?? {};
            const inferenceParams: Record<string, any> = Object.assign({}, params);
            if ("max_tokens" in inferenceParams) {
                inferenceParams.max_completion_tokens = params.max_tokens;
                delete inferenceParams.max_tokens;
            }
            if (verbosity?.options) {
                console.log("Options", localOptions);
            }
            inferenceParams.stream = params?.stream ?? true;
            //console.log("STREAM", inferenceParams.stream, params?.stream)
            let serverStats: PerformanceMetrics = {
                cache_n: 0,
                prompt_n: 0,
                prompt_ms: 0,
                prompt_per_token_ms: 0,
                prompt_per_second: 0,
                predicted_n: 0,
                predicted_ms: 0,
                predicted_per_token_ms: 0,
                predicted_per_second: 0,
                draft_n: 0,
                draft_n_accepted: 0
            };
            let msgs = new Array<{
                role: ChatCompletionRole;
                content?: string | Array<ChatCompletionContentPart>;
                reasoning_content?: string;
                tool_calls?: Array<ChatCompletionMessageToolCall>;
            }>();
            //console.log("LOCAL OPTS HIST:")
            //console.dir(localOptions?.history, { depth: 7 });
            if (localOptions?.history) {
                msgs = buildMessagesHistory(localOptions.history, localOptions);
                //console.log("Local history:\n", msgs)
            }
            //console.log("\nCLIENT HIST OUT", localOptions?.agentName ?? this.name, localOptions?.isToolCall, msgs);
            //console.log("AGENT IP", inferenceParams);
            if (inferenceParams?.images) {
                const usermsgs = new Array<ChatCompletionContentPart>();
                if (prompt.length > 0) {
                    const um: ChatCompletionContentPartText = { type: "text", text: prompt }
                    usermsgs.push(
                        um
                    );
                }
                (inferenceParams.images as Array<string>).forEach(imgStr => {
                    const imgData = imgStr.startsWith("http") ? imgStr : `data:image/jpeg;base64,${imgStr}`;
                    usermsgs.push(
                        { type: "image_url", image_url: { url: imgData, detail: "auto" } }
                    )
                });
                delete inferenceParams.images;
                msgs.push({ role: "user", content: usermsgs })
            } else if (prompt.length > 0) {
                //console.log("CLIENT PUSH USER TURN", { role: "user", content: prompt });
                msgs.push({ role: "user", content: prompt });
            }
            let tools: Array<ChatCompletionTool> = [];
            this.tools = {};
            if (localOptions?.tools) {
                localOptions.tools.forEach(t => {
                    this.tools[t.name] = t;
                    const finalToolCall = convertToolCallSpec(t);
                    //console.log("Tool call def:")
                    //console.dir(finalToolCall, { depth: 5 });
                    tools.push(finalToolCall);
                });
            }
            if (localOptions?.assistant) {
                msgs.push({ role: "assistant", content: localOptions.assistant });
            }
            if (params?.extra) {
                //inferenceParams = { ...inferenceParams, ...params.extra };
                for (const [k, v] of Object.entries(params.extra)) {
                    inferenceParams[k] = v
                }
                delete inferenceParams.extra;
            }
            let i = 1;
            let text = "";
            let thinkingText = "";
            let isThinking = false;
            const toolCalls = new Array<ToolCallSpec>();
            if (!inferenceParams.stream) {
                const ip: ChatCompletionCreateParamsNonStreaming = {
                    // @ts-ignore
                    messages: msgs,
                    model: localOptions?.model ?? this.model,
                    parallel_tool_calls: true,
                    ...inferenceParams,
                };
                if (tools.length > 0) {
                    ip.tools = tools;
                    ip.tool_choice = "auto";
                }
                //console.log("IP", JSON.stringify(ip, null, 2));            
                const _url = `/chat/completions`;
                //console.log("URL", _url);
                const res = await this.api.post<Record<string, any>>(_url, ip, false);
                if (!res.ok) {
                    throw new Error(`${res.statusText} ${res.status}`);
                }
                //const completion = await this.openai.chat.completions.create(ip);
                //console.log("RESP", JSON.stringify(res, null, "  "));
                const completion = res.data;
                text = res.data.choices[0].message.content ?? "";
                i = text.length > 0 ? text.length : (completion.usage?.completion_tokens ?? 0);
                serverStats = completion?.timings ?? {};
                if (completion.choices[0].finish_reason == "tool_calls") {
                    //console.log("TOOL CALLS NO STREAM:");
                    //console.dir(completion.choices[0].message.tool_calls, { depth: 8 })
                    const tcs = completion.choices[0].message.tool_calls as Array<ChatCompletionMessageFunctionToolCall> ?? [];
                    tcs?.forEach(tc => {
                        const toolCall: ToolCallSpec = {
                            id: tc.id ?? generateId(),
                            name: tc.function.name,
                        }
                        if (tc?.function?.arguments) {
                            try {
                                const parsedTc = JSON.parse(tc.function.arguments);
                                toolCall.arguments = parsedTc
                            } catch (e) {
                                throw new Error(`${e}\n\nTool call arguments parsing error: \n${tc.function.arguments}`)
                            }
                        }
                        toolCalls.push(toolCall)
                    });
                }
            } else {
                //console.log("C OPTS", localOptions?.onPromptProcessingProgress !== undefined ? true : false, localOptions?.onPromptProcessingProgress)
                //console.log("Local history:\n", msgs);
                const ip: ChatCompletionCreateParamsStreaming & { return_progress?: boolean } = {
                    // @ts-ignore
                    messages: msgs,
                    model: localOptions?.model ?? this.model,
                    parallel_tool_calls: true,
                    ...inferenceParams,
                    stream: true,
                    return_progress: localOptions?.onPromptProcessingProgress !== undefined ? true : false,
                };
                if (localOptions?.debug) {
                    console.log(`\n-------- ${localOptions?.agentName} [${ip.model}] ${this.name} -------`);
                    //console.log("Model:", ip.model);
                    if (inferenceParams) {
                        let kvparams = new Array<any>();
                        for (const [k, v] of Object.entries(inferenceParams)) {
                            kvparams.push(k, v);
                        }
                        console.log("Inference params:", ...kvparams);
                        if (localOptions?.variables) {
                            console.log("Variables:", Object.keys(localOptions.variables));
                        }
                        if (localOptions?.tools) {
                            const t = localOptions.tools.map(_t => _t.name);
                            console.log("Tools:", t)
                        }
                        if (localOptions?.isToolsRouter) {
                            console.log("Tool router:", localOptions.isToolsRouter)
                        }
                    }
                    if (localOptions?.history && localOptions.history.length > 0) {
                        console.log(`-------------------- History ${localOptions?.agentName} -----------------------`);
                        displayMessagesHistory(msgs);
                        //const hms = buildMessagesHistory(localOptions.history, localOptions);
                        //console.dir(hms, { depth: 4 })
                    } else {
                        console.log(`-------------------- History ${localOptions?.agentName} -----------------------`);
                        if (localOptions?.system) {
                            console.log(0, "SYSTEM:", formatLimitTxt(localOptions.system));
                        }
                        console.log(1, "USER:", formatLimitTxt(prompt));
                    }
                    console.log(`----------------------------------------------------`);
                }
                if (tools && tools.length > 0) {
                    ip.tools = tools;
                    ip.tool_choice = "auto";
                }
                const headers: Record<string, string> = {
                    'Content-Type': 'application/json',
                    //'Accept': 'text/event-stream',
                };
                if (this.apiKey.length > 0) {
                    headers["Authorization"] = `Bearer ${this.apiKey}`
                }
                const _url = `${this.serverUrl}/chat/completions`;
                const body = JSON.stringify(ip);
                const response = await fetch(_url, {
                    method: 'POST',
                    headers: headers,
                    body: body,
                    signal: runController.signal,
                });
                if (!response.ok) {
                    const jerr = await response.json();
                    const err = jerr?.error ?? await response.text();
                    const perr = typeof err == "string" ? JSON.parse(err) : err;
                    const msg = perr.message;
                    console.error(localOptions?.agentName, err);
                    if (events?.onError) {
                        events.onError(perr, localOptions?.agentName ?? "");
                        return { text: `Inference response error: ${msg}` } as InferenceResult;
                    } else {
                        throw new Error(`Inference server error: ${msg}`)
                    }
                }
                if (!response.body) {
                    const err = "No response body";
                    console.error(localOptions?.agentName, err);
                    if (events?.onError) {
                        events.onError(new Error(err), localOptions?.agentName ?? "");
                    };
                    throw new Error("No response body")
                }
                let buf = new Array<string>();
                const reader = response.body.getReader();
                type AccumulatedToolCall = {
                    id: string;
                    function: {
                        name: string;
                        arguments: string;
                    };
                    type: string;
                    index: number;
                };
                const accumulatedToolCalls = new Map<number, AccumulatedToolCall>();
                const toolCallsInProgress = new Map<number, ToolCallSpec>();
                let finishReason: string | undefined = undefined;
                let toolCallsFlushed = false;
                let promptProcessingStats: PromptProcessingProgress = {
                    "total": 0,
                    "cache": 0,
                    "processed": 0,
                    "time_ms": 0,
                    "tps": 0,
                };
                let i = 1;
                const emitToolCallInProgress = () => {
                    if (!events.onToolCallInProgress) return;
                    const copy = Array.from(toolCallsInProgress.values()).map(tc => ({ ...tc }));
                    events.onToolCallInProgress(copy, localOptions?.agentName ?? "");
                };

                /**
                 * Materialize accumulated tool calls. Called exactly once, after the read loop,
                 * regardless of finish_reason. Idempotent.
                 * @param source - why the stream ended; used for logging only.
                 */
                const flushToolCalls = (source: string) => {
                    //console.log("FLUSH TC ACC", accumulatedToolCalls.values());
                    if (toolCallsFlushed) return;
                    toolCallsFlushed = true;
                    for (const rtc of accumulatedToolCalls.values()) {
                        const name = rtc.function.name?.trim();
                        if (!name) {
                            console.warn(`${localOptions?.agentName ?? this.name}: dropped tool call #${rtc.index}: no function name (stream ended: ${source})`);
                            continue;
                        }
                        const raw = (rtc.function.arguments ?? "").trim();
                        let args: any;
                        if (raw.length > 0) {
                            try {
                                args = JSON.parse(raw);
                            } catch (e) {
                                const msg = `${localOptions?.agentName ?? this.name}: tool call "${name}" has invalid arguments JSON — call dropped. Raw: ${raw}`;
                                console.warn(msg);
                                if (events.onError) {
                                    events.onError(msg, localOptions?.agentName ?? "");
                                }
                                continue;
                            }
                        }
                        const id = rtc.id.length > 0 ? rtc.id : generateId();
                        toolCalls.push({ id, name, arguments: args });
                        if (verbosity?.tools) {
                            console.log("* Initiating tool call", name, `(flush: ${source})`);
                        }
                    }
                    if (accumulatedToolCalls.size > 0 && finishReason !== "tool_calls") {
                        console.warn(`${localOptions?.agentName ?? this.name}: recovered ${toolCalls.length} tool call(s) without finish_reason "tool_calls" (finish_reason=${finishReason ?? "none"}, source=${source})`);
                    }
                };

                const parser = createParser({
                    onEvent: (event) => {
                        const done = event.data === '[DONE]';
                        if (!done) {
                            const payload = JSON.parse(event.data);
                            //console.log("PAYLOAD", payload);
                            //console.log("PL", this?.onPromptProcessingProgress, payload);
                            if (payload?.prompt_progress) {
                                if (events?.onPromptProcessingProgress) {
                                    const rpr = payload.prompt_progress as PromptProcessingProgress;
                                    const pr = calcPromptProcessingProgress(rpr);
                                    promptProcessingStats = rpr;
                                    events.onPromptProcessingProgress(pr, this.name);
                                }
                            }
                            else if (i == 1) {
                                if (events.onStartEmit) {
                                    events.onStartEmit(calcPromptProcessingProgress(promptProcessingStats), localOptions?.agentName ?? this.name)
                                }
                            }
                            const choice = payload.choices?.[0];
                            if (!choice) return;

                            // finish_reason must be read BEFORE the delta guard: many servers/proxies send the
                            // final chunk without a `delta` key.
                            const fr = choice.finish_reason as string | undefined | null;
                            if (fr) {
                                //console.log("FR", fr);
                                //console.log("C", choice);
                                finishReason = fr;
                                reader.cancel();   // stream is over — stop reading; the flush happens after the loop
                            }

                            const delta = choice.delta;
                            if (!delta) return;

                            // Check for tool calls in the delta
                            if (delta.tool_calls && delta.tool_calls.length > 0) {
                                //console.log("DELTA TC", delta.tool_calls);
                                for (const toolCallDelta of delta.tool_calls) {
                                    // tolerate deltas without an index: continue the last known tool call
                                    const lastIndex = accumulatedToolCalls.size > 0 ? Math.max(...accumulatedToolCalls.keys()) : -1;
                                    const index = typeof toolCallDelta.index === "number" ? toolCallDelta.index : (lastIndex >= 0 ? lastIndex : 0);
                                    if (!accumulatedToolCalls.has(index)) {
                                        // new tool call — no parsing here (arguments are still partial)
                                        const id = toolCallDelta.id?.length ? toolCallDelta.id : generateId();
                                        accumulatedToolCalls.set(index, {
                                            id,
                                            function: {
                                                name: toolCallDelta.function?.name ?? "",
                                                arguments: toolCallDelta.function?.arguments ?? "",
                                            },
                                            type: toolCallDelta.type ?? "function",
                                            index,
                                        });
                                        toolCallsInProgress.set(index, { id, name: toolCallDelta.function?.name, arguments: {} });
                                        if (isThinking) {
                                            isThinking = false;
                                            if (events.onEndThinking) {
                                                events.onEndThinking(localOptions?.agentName ?? "")
                                            }
                                        }
                                        emitToolCallInProgress();
                                    } else {
                                        // continuation delta
                                        const acc = accumulatedToolCalls.get(index)!;
                                        const argChunk = toolCallDelta.function?.arguments ?? "";
                                        if (localOptions?.debug && argChunk) {
                                            process.stdout.write(argChunk)
                                        }
                                        if (argChunk && events.onToolCallToken) {
                                            events.onToolCallToken(argChunk, this.name)
                                        }
                                        if (toolCallDelta.function?.name) {
                                            acc.function.name = toolCallDelta.function.name;
                                        }
                                        if (argChunk) {
                                            acc.function.arguments += argChunk;
                                        }
                                    }
                                }
                            }
                            if (delta?.reasoning_content) {
                                if (!isThinking) {
                                    isThinking = true;
                                    if (events.onStartThinking) {
                                        events.onStartThinking(localOptions?.agentName ?? "")
                                    }
                                }
                                thinkingText += delta.reasoning_content;
                                if (events.onThinkingToken) {
                                    events.onThinkingToken(delta.reasoning_content, localOptions?.agentName ?? "");
                                }
                            } else {
                                const t = delta?.content;
                                if (t) {
                                    if (isThinking) {
                                        isThinking = false;
                                        if (events.onEndThinking) {
                                            events.onEndThinking(localOptions?.agentName ?? "")
                                        }
                                    }
                                    if (events.onToken) {
                                        events.onToken(t, localOptions?.agentName ?? "");
                                    }
                                    buf.push(t);

                                }
                            }
                            if (payload?.timings) {
                                serverStats = payload.timings
                            }
                            if (!payload?.prompt_progress) {
                                ++i
                            }
                        } else {
                            reader.cancel();
                            return;
                        }
                    }
                });
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) {
                        //console.log("DONE");
                        break;
                    }
                    // Enqueue the raw chunk bytes into the parser
                    const chunk = new TextDecoder().decode(value);
                    parser.feed(chunk);
                }
                // Single materialization point, independent of finish_reason: truncated streams,
                // `finish_reason: "stop"`, delta-less finish chunks and plain EOF all end up here.
                flushToolCalls(finishReason ? `finish_reason=${finishReason}` : "stream-end");
                text = buf.join("");
            }
            const ir: InferenceResult = {
                text: text,
                thinkingText: thinkingText,
                stats: serverStats,
            };
            if (toolCalls.length > 0) {
                ir.toolCalls = toolCalls;
                if (verbosity?.toolResults) {
                    console.log("=> Tools calls:");
                    console.dir(toolCalls, { depth: 6 })
                }
            }
            if (isThinking) {
                isThinking = false;
                if (events.onEndThinking) {
                    events.onEndThinking(localOptions?.agentName ?? "")
                }
            }
            if (events.onEndEmit) {
                events.onEndEmit(ir, localOptions?.agentName ?? "")
            }
            return ir
        } finally {
            activeRunsByLm.get(this)?.delete(runId);
        }
    }

    async applyTemplate(messages: Array<ChatCompletionHistoryTurn>, modelName: string): Promise<{ prompt: string; }> {
        const baseUrl = this.serverUrl.replace("/v1", "");
        const api = useApi({
            serverUrl: baseUrl,
            credentials: "omit",
        });
        api.addHeader('Content-Type', 'application/json')
        if (this.apiKey.length > 0) {
            api.addHeader("Authorization", `Bearer ${this.apiKey}`);
        }
        const res = await api.post<{ prompt: string; }>("/apply-template", {
            messages: messages,
            model: modelName,
        });
        if (!res.ok) {
            const m = `applying template ${res.status} ${res.statusText} ${res.text}`
            if (this.onError) {
                console.warn(m);
                this.onError(m, this.name)
            } else {
                throw new Error(m)
            }
        }
        return res.data
    }

    /**
     * Aborts a currently running inference task.
     * - `abort("agentName")` → abort all active runs of that agent
     *   (parallel invocations of the same subagent are all stopped)
     * - `abort()` → abort all active runs
     */
    async abort(agentName?: string): Promise<void> {
        const runs = activeRunsByLm.get(this);
        if (!runs) {
            return;
        }
        for (const run of runs.values()) {
            if (agentName === undefined || run.agentName === agentName) {
                run.controller.abort();
            }
        }
    }
}

export {
    Lm
};
