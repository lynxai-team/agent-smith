import type { AgentCallbacks, AgentParams, AgentSettings, AgentSpec, ClientInferenceOptions, HistoryTurn, InferenceCallbacks, InferenceResult, InferenceStats, ToolCallSpec, ToolSpec, ToolTurn, VerbosityOptions } from "@agent-smith/types";
import type { AgentInferenceOptions, PerformanceMetrics } from "@agent-smith/types";
import { Lm } from "./client.js";
import { convertStats } from "./stats.js";
import YAML from 'yaml';
import { applyVariables } from "./variables.js";

class Agent {
    name: string = "unamed";
    lm: Lm;
    tools: Record<string, ToolSpec> = {};
    history: Array<HistoryTurn> = [];
    spec?: AgentSpec;
    onToolCall?: (tc: ToolCallSpec, type: string, from: string) => void;
    onToolCallEnd?: (tc: ToolCallSpec, tr: any, type: string, from: string) => void;
    onToolsTurnStart?: (tc: Array<ToolCallSpec>, from: string) => void;
    onToolsTurnEnd?: (tt: Array<ToolTurn>, from: string) => void;
    onTurnStart?: (from: string) => void;
    onTurnEnd?: (ht: Array<HistoryTurn>, from: string) => void;
    onAssistant?: (txt: string, from: string) => void;
    onThink?: (txt: string, from: string) => void;

    constructor(params: AgentParams, spec?: AgentSpec) {
        this.lm = params.lm;
        if (params?.name) {
            this.name = params.name;
        }
        // lm params
        if (params?.onToken) {
            this.lm.onToken = params.onToken;
        }
        if (params?.onThinkingToken) {
            this.lm.onThinkingToken = params.onThinkingToken;
        }
        if (params?.onStartEmit) {
            this.lm.onStartEmit = params.onStartEmit;
        }
        if (params?.onEndEmit) {
            this.lm.onEndEmit = params.onEndEmit;
        }
        if (params?.onError) {
            this.lm.onError = params.onError;
        }
        if (params?.onToolCallInProgress) {
            this.lm.onToolCallInProgress = params.onToolCallInProgress;
        }
        // agent params
        this.onToolCall = params?.onToolCall;
        this.onToolCallEnd = params?.onToolCallEnd;
        this.onToolsTurnStart = params?.onToolsTurnStart;
        this.onTurnStart = params?.onTurnStart;
        this.onToolsTurnEnd = params?.onToolsTurnEnd;
        this.onTurnEnd = params?.onTurnEnd;
        this.onAssistant = params?.onAssistant;
        this.onThink = params?.onThink;
        if (spec) {
            this.spec = spec;
        }
    }

    static fromYaml(params: AgentParams, txt: string) {
        const data = YAML.parse(txt);
        return new Agent(params, data as AgentSpec)
    }

    async run(
        prompt: string,
        options: AgentInferenceOptions & Record<string, any> = {},
    ): Promise<InferenceResult> {
        let localOptions: AgentInferenceOptions & Record<string, any> = Object.assign({}, options);
        //console.log("AGENT OPTS IN", localOptions);
        /*if (localOptions?.isToolCall) {
            console.log("START AGENT TC HIST", this.name, localOptions.history);
            const hist = localOptions.history?.pop();
            if (!hist) {
                throw new Error(`subagent tool call no history ${this.name} ${localOptions}`)
            }
            // subagents use fresh context
            localOptions.history = [hist];
            this.history = [hist];
            console.log("END AGENT TC HIST", this.name, localOptions.history);
        } else*/
        //console.log("AGENT IN OPTS", localOptions);
        if (localOptions?.history) {
            this.history = localOptions.history;
        }
        this.tools = {};
        if (localOptions?.tools) {
            localOptions.tools.forEach(t => {
                this.tools[t.name] = t;
            });
        }
        let finalPrompt = prompt;
        //console.log("================= Agent", this.name, "OPTS", localOptions);
        //console.log("Agent", this.name, "SPEC", this.spec);
        if (this?.spec) {
            applyVariables(this.spec, localOptions);
            // model
            if (!options?.isToolCall) {
                if (!localOptions?.model) {
                    if (!this.spec?.model) {
                        const msg = `${this.name}: provide a model in agent spec or runtime options`;
                        console.error(msg);
                        if (localOptions?.onError) {
                            localOptions.onError(msg, this.name)
                            // @ts-ignore
                            return { text: "", stats: {} }
                        } else {
                            throw new Error(msg)
                        }
                    }
                    localOptions.model = this.spec.model;
                }
                if (!localOptions.params) {
                    localOptions.params = this.spec.inferParams;
                }
            } else {
                if (!options?.propagateModel) {
                    if (!this.spec?.model) {
                        throw new Error(`${this.name} subagent: provide a model in subagent spec or set propagateModel from main agent to true`)
                    }
                    if (!options?.useAgentSettings) {
                        localOptions.model = this.spec.model;
                    }
                }
                if (!options?.propagateInferParams) {
                    if (!options?.useAgentSettings) {
                        localOptions.params = this.spec.inferParams;
                    }
                }
                if (this.spec?.tools) {
                    localOptions.tools = this.spec.tools;
                }
            }
            // dynamic model name using variable substitution
            if (localOptions?.model?.startsWith("{")) {
                const varname = localOptions.model.trim().substring(1, localOptions.model.length - 1);
                if (Object.keys(options).includes(varname)) {
                    localOptions.model = options[varname];
                }
            }
            //console.log("OPTS", this.name, localOptions);
            /*console.log("M", localOptions?.model);
            console.log("B", localOptions?.backend);
            console.log("ASB", this?.spec?.backend);*/
            // variables

            //console.log("IPOPTS", localOptions?.params);
            //console.log("SPECOPTS", this?.spec?.name, this?.spec?.inferParams);
            // prompt
            finalPrompt = this.spec.prompt.replace("{prompt}", prompt);
            if (this.spec?.description) {
                localOptions.isToolsRouter = this.spec.description.includes("routing agent")
            }
            if (this.spec.template?.system && !localOptions?.system) {
                localOptions.system = this.spec.template.system;
            }
            if (this.spec?.shots) {
                localOptions.history = localOptions?.history ? [...this.spec.shots, ...localOptions.history] : this.spec.shots;
            }
        }
        //console.log("OPTS AGENT FINAL", localOptions);
        return await this._runAgent(1, finalPrompt, localOptions)
    }

    private async _runAgent(
        it: number,
        prompt: string,
        localOptions: AgentInferenceOptions & Record<string, any>,
    ) {
        const verbosity: VerbosityOptions = localOptions?.verbosity ?? { events: true };
        //console.log("START RUN AGENT", this.name);
        const clientEvents: InferenceCallbacks = {
            onStartThinking: localOptions?.onStartThinking,
            onEndThinking: localOptions?.onEndThinking,
            onToken: localOptions?.onToken,
            onThinkingToken: localOptions?.onThinkingToken,
            onStartEmit: localOptions?.onStartEmit,
            onEndEmit: localOptions?.onEndEmit,
            onError: localOptions?.onError,
            onToolCallInProgress: localOptions?.onToolCallInProgress,
            onPromptProcessingProgress: localOptions?.onPromptProcessingProgress,
        };
        const events: AgentCallbacks = {
            onToolCall: localOptions?.onToolCall ?? this.onToolCall,
            onToolCallEnd: localOptions?.onToolCallEnd ?? this.onToolCallEnd,
            onToolsTurnStart: localOptions?.onToolsTurnStart ?? this.onToolsTurnStart,
            onToolsTurnEnd: localOptions?.onToolsTurnEnd ?? this.onToolsTurnEnd,
            onTurnStart: localOptions?.onTurnStart ?? this.onTurnStart,
            onTurnEnd: localOptions?.onTurnEnd ?? this.onTurnEnd,
            onAssistant: localOptions?.onAssistant ?? this.onAssistant,
            onThink: localOptions?.onThink ?? this.onThink,
            pause: localOptions?.pause ?? undefined,
        }
        const pauseController = events?.pause;
        if (pauseController?.isActive) {
            console.log("START PAUSE");
            await pauseController.wait;
        }
        if (events?.onTurnStart) {
            events.onTurnStart(this.name)
        }
        const baseOpts = {
            ...localOptions,
        };
        baseOpts.tools = Object.values(this.tools);
        if (!baseOpts?.history) {
            baseOpts.history = this.history;
        }
        //console.log("BASE OPTS", baseOpts);
        // check start assistant message
        if (this.spec?.template?.assistant) {
            baseOpts.history.push({
                assistant: this.spec.template.assistant
            })
        }
        //console.log("AGENT OPTS", baseOpts);
        localOptions = { ...baseOpts, ...clientEvents, ...events };
        const clientOpts: ClientInferenceOptions = { ...localOptions, agentName: this.name };
        //localOptions.history = this.history;
        /*if (localOptions?.debug) {
            console.log("-----------", localOptions.model, "-----------");
            if (localOptions?.system) {
                console.log("SYSTEM:", localOptions.system, "\n");
            }
            console.log("PROMPT:", prompt);
            console.log("----------------------------------------------")
            console.log("Infer params:", localOptions.params);
            console.log("----------------------------------------------")
        }*/
        //console.log("AGENT CLIENT OPS", clientOpts);
        //console.log("AGENT", this);
        //console.log("PROMPT:", prompt);
        const res = await this.lm.infer(prompt, clientOpts);
        //console.log("END AGENT RES", res);
        const stats = res?.stats ? convertStats(res.stats) : undefined;
        //console.log("(AGENT) RUN RES:");
        //console.dir(res, { depth: 8 })
        //console.log("IT", it, prompt);
        const ht: HistoryTurn = { user: prompt, stats: stats };
        if (localOptions?.params?.images) {
            ht.images = localOptions.params.images;
            // clear images from options
            delete localOptions.params.images
        }
        this.history.push(ht);
        //console.log(it, this.name, "tc:", localOptions?.isToolCall, "history:");
        //console.dir(this.history, { depth: 5 })
        let _res = res;
        const historyTurn: HistoryTurn = { stats: stats };
        const toolsResults = new Array<ToolTurn>();
        if (_res?.thinkingText) {
            if (_res.thinkingText.length > 0) {
                if (events.onThink) {
                    events.onThink(_res.thinkingText, this.name);
                };
                historyTurn.think = res.thinkingText;
            }
        }
        if (_res?.text) {
            if (_res.text.length > 0) {
                if (events.onAssistant) {
                    events.onAssistant(_res.text, this.name);
                }
                historyTurn.assistant = res.text;
            }
        }
        let imageDataFromToolCall = new Array<{ path: string, data: string }>();
        if (res?.toolCalls) {
            //console.log("TTS", this.name);
            if (events.onToolsTurnStart) {
                events.onToolsTurnStart(res.toolCalls, this.name);
            }
            //historyTurn.tools = [];
            const toolNames = Object.keys(this.tools);
            const syncTools = new Array<() => Promise<void>>();
            const parallelTools = new Array<() => Promise<void>>();
            let isAbort = false;
            for (const tc of res.toolCalls) {
                if (!historyTurn.tools) {
                    historyTurn.tools = []
                }
                historyTurn.tools.push({ call: tc, response: null, from: this.name, type: "" })
                const tool = this.tools[tc.name];
                if (!tool) {
                    // feed the error back to the model as a tool result so it can recover,
                    // instead of killing the whole run
                    const msg = `[Error] tool "${tc.name}" does not exist. Available tools: ${toolNames.join(", ")}`;
                    console.warn(this.name, msg);
                    if (events?.onToolCall) {
                        events.onToolCall(tc, "action", this.name);
                    }
                    toolsResults.push({ call: tc, response: msg, from: this.name, type: "action" });
                    if (events?.onToolCallEnd) {
                        events.onToolCallEnd(tc, msg, "action", this.name);
                    }
                    continue;
                }
                //console.log("AGENT TOOL", tool);
                let canRun = true;
                if (tool?.canRun) {
                    canRun = await tool.canRun(tc);
                }
                //console.log("AGENT TOOL CAN", canRun);
                if (canRun) {
                    const type = this.tools[tc.name].type;
                    if (events?.onToolCall) {
                        //console.log("TCT", this.tools[tc.name]);                        
                        events.onToolCall(tc, type, this.name);
                    }
                    //console.log("PTH", this.history);
                    const f = async () => {
                        //console.log("EXEC TOOL", tc.name);
                        let toolCallResult: any;
                        let ok = false;
                        try {
                            const toolCallOpts = { ...localOptions, ...tc.arguments };
                            if (tool?.agentType !== "worker") {
                                // discard history
                                toolCallOpts.history = []
                                if (toolCallOpts?.system) {
                                    delete toolCallOpts.system
                                }
                                if (toolCallOpts?.tools) {
                                    delete toolCallOpts.tools
                                }
                            } else {
                                toolCallOpts.history = this.history;
                            }
                            toolCallOpts.caller = this.name;
                            //console.log("TC TYPE", tool.name, tool.type, "/", tool?.agentType);
                            //console.log("EXEC TC OPTs", tc.name, tool?.type, tool?.agentType, "c=" + toolCallArgs.toolOptions?.caller);
                            //console.log("TOOLOPTS", toolCallOpts);
                            toolCallResult = await tool.execute({ ...tc.arguments, toolOptions: toolCallOpts });
                            //console.log("TCR*******", toolCallResult);
                            if (toolCallResult?.imagesData) {
                                imageDataFromToolCall = toolCallResult.imagesData as Array<{ path: string, data: string }>;
                                delete toolCallResult.imagesData
                            }
                            ok = true;
                        } catch (e) {
                            toolCallResult = `[Error] running tool call ${e},\n ${JSON.stringify(tc, null, 2)}`;
                            //if (verbosity?.events) {
                            console.log("[X] Tool", tool.name, "execution error:", toolCallResult);
                            //}
                            if (clientEvents?.onError) {
                                clientEvents?.onError(toolCallResult, this.name);
                            }
                            //throw new Error(m)
                        }
                        //console.log("END EXEC TOOL", tc.name, toolCallResult);
                        if (verbosity?.toolResults && ok) {
                            console.log("[x] Executed tool", tool.name + ":\n", toolCallResult);
                        }
                        const storedResponse = toolCallResult === undefined ? "[Tool returned no output]" : toolCallResult;
                        toolsResults.push({ call: tc, response: storedResponse, from: this.name, type: tool.type });
                        if (events?.onAssistant && tool.type == "agent") {
                            if (typeof toolCallResult == "object") {
                                const ln = Object.keys(toolCallResult).length;
                                if ((toolCallResult?.type == "agent" && ln == 1) || ln == 0) {
                                    console.log("Request aborted from subagent tool call", this.name), toolCallResult;
                                    isAbort = true;
                                    this.lm.abort();
                                    return
                                }
                            }
                            //console.log("TOOL CALL RESP ASSISTANT", toolCallResult);
                            if (toolCallResult?.assistant) {
                                events?.onAssistant(toolCallResult.assistant, this.name)
                            }
                        }
                        if (events?.onToolCallEnd) {
                            const type = this.tools[tc.name].type;
                            events.onToolCallEnd(tc, toolCallResult, type, this.name);
                        }
                        //console.log("TCE", this.name, JSON.stringify(toolCallResult));                    
                    };
                    if (tool.parallelCalls) {
                        parallelTools.push(f)
                    } else {
                        syncTools.push(f);
                    }
                } else {
                    const msg = `[Error] the execution permission for the ${tool.name} tool was denied`;
                    // record a synthetic result so the history never ends with an unresolved tool call
                    toolsResults.push({ call: tc, response: msg.toString(), from: this.name, type: tool.type });
                    if (verbosity?.events) {
                        if (events?.onToolCallEnd) {
                            events.onToolCallEnd(tc, msg, this.tools[tc.name].type, this.name)
                        }
                        console.log(msg);
                    }
                }
            }
            if (parallelTools.length > 0) {
                await Promise.allSettled(parallelTools.map(f => f()));
            }
            if (syncTools.length > 0) {
                for (const f of syncTools) {
                    await f()
                }
            }
            if (isAbort) {
                const r: InferenceResult = { text: "", thinkingText: "", stats: {} as PerformanceMetrics };
                return r
            }
            if (events?.onToolsTurnEnd) {
                events.onToolsTurnEnd(toolsResults, this.name);
            }
            //console.log("TC HT", this.name, "tc", localOptions?.isToolCall ?? false);
            //console.dir(ht, { depth: 5 })            
            //localOptions.history?.push(ht);
            //console.log("TC HIST", this.name, "tc", localOptions?.isToolCall ?? false);
            //console.dir(this.history, { depth: 5 })
            //console.dir(ht, { depth: 5 })
            if (localOptions?.isToolsRouter) {
                const fres: InferenceResult = {
                    text: JSON.stringify(toolsResults.map(tr => tr.response)),
                    thinkingText: res.thinkingText ?? "",
                    stats: res.stats,
                    toolCalls: res.toolCalls,
                }
                //console.log("TURN END ROUTING", this.name, toolsResults.map(tr => tr.response));
                if (events?.onTurnEnd) {
                    events.onTurnEnd(this.history, this.name)
                }
                return fres
            }
            //console.log("HISTORY:");
            //console.dir(localOptions.history, {depth: 8});         
            if (localOptions?.tools) {
                localOptions.tools = Object.values(this.tools);
            }
            //console.log("END TURN HIST", historyTurn);
            let runOptions = Object.assign({}, localOptions);
            let pr = "";
            if (imageDataFromToolCall.length > 0) {
                const imgs = imageDataFromToolCall.map(imd => imd.path).join(", ");
                const plural = imageDataFromToolCall.length > 1 ? 's' : '';
                const imgData = imageDataFromToolCall.map(imd => imd.data);
                // manage history
                if (!historyTurn?.tools) {
                    historyTurn.tools = []
                }
                const nt = historyTurn.tools.filter(t => t.call.name !== "open-image");
                historyTurn.tools = nt;
                //historyTurn.assistant = `Opening image${plural} ${imgs} ...`;
                this.history.push(historyTurn);
                runOptions.history = this.history;
                if (!runOptions?.params) {
                    runOptions.params = {}
                }
                runOptions.params.images = imgData;
                //pr = `Image${plural} available${plural}`
                imageDataFromToolCall = []
            } else {
                if (toolsResults) {
                    if (historyTurn?.tools) {
                        for (const tr of toolsResults) {
                            const callIdx = historyTurn.tools.findIndex(item => item.call.id === tr.call.id);
                            if (callIdx == -1) {
                                throw new Error(`no tool call id for result ${tr} in history turn tools ${historyTurn.tools}`)
                            }
                            historyTurn.tools[callIdx].response = tr.response;
                        }
                    }
                    //this.history.push({ tools: toolsResults, stats: stats })
                }
                this.history.push(historyTurn);
                runOptions.history = this.history;
            }
            if (events?.onTurnEnd) {
                events.onTurnEnd(this.history, this.name)
            }
            //console.log("HISTORY TURN\n", historyTurn);
            //console.log("END LOOP HIST", this.name + ":");
            //console.dir(this.history, { depth: 6 });
            _res = await this._runAgent(it + 1, pr, runOptions);
            //console.log("END RUN AGENT TC", this.name);
        } else {
            if (res.thinkingText && (res.text.length == 0 && !res.toolCalls)) {
                // patch thinking only loop
                console.warn("Detected a response with only thinking text, re-runing agent")
                await this._runAgent(it + 1, "", localOptions);
            }
            this.history.push(historyTurn);
            if (events?.onTurnEnd) {
                events.onTurnEnd(this.history, this.name)
            }
        }
        return _res
    }
}

export {
    Agent
};

