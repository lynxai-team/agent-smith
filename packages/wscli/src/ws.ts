import type { WsClientMsg, FeatureType, ToolCallSpec, WsRawServerMsg, ServerParams, InferenceResult, PromptProcessingInProgressStats } from "@agent-smith/types";
import type { HistoryTurn } from "@agent-smith/types";
import ReconnectingWebSocket from 'reconnecting-websocket';

const useWsServer = (params: ServerParams, port = 5184) => {
    //console.log("WS PARAMS", params);
    let url = `ws://localhost:${port}/ws`;
    if (params?.url) {
        url = params.url;
    }
    let ws = new ReconnectingWebSocket(url);

    ws.onopen = function(event) {
        console.log('Connected to WebSocket server');
    };

    ws.onmessage = function(event: MessageEvent) {
        let data: WsRawServerMsg;
        try {
            data = JSON.parse(event.data) as WsRawServerMsg;
        } catch (e) {
            throw new Error(`can not parse data: ${e}\nMSG: ${event.data}`)
        }
        //console.log('Received message:', data);
        const type = data.type;
        const from = data.from;
        const msg = data.msg;
        /*const s = event.data.split(sep);
        const type = s[0];
        const msg = s[1];
        if (type != "token") {
            console.log(type, msg)
        }*/
        switch (type) {
            case "error":
                if (params?.onError) {
                    params.onError(msg, from)
                } else {
                    console.error(from, msg)
                }
                break;
            case "startemit":
                if (params?.onStartEmit) {
                    const m = JSON.parse(msg) as PromptProcessingInProgressStats;
                    params.onStartEmit(m, from)
                }
                break
            case "token":
                if (params?.onToken) {
                    params.onToken(msg, from);
                }
                break
            case "thinkingtoken":
                if (params?.onThinkingToken) {
                    params.onThinkingToken(msg, from);
                }
                break
            case "turnstart":
                if (params?.onTurnStart) {
                    params.onTurnStart(from)
                }
                break
            case "turnend":
                if (params?.onTurnEnd) {
                    params.onTurnEnd(JSON.parse(msg), from)
                }
                break
            case "assistant":
                if (params?.onAssistant) {
                    params.onAssistant(msg, from)
                }
                break
            case "think":
                if (params?.onThink) {
                    params.onThink(msg, from)
                }
                break
            case "thinkingstart":
                if (params?.onStartThinking) {
                    params.onStartThinking(from)
                }
                break
            case "thinkingend":
                if (params?.onEndThinking) {
                    params.onEndThinking(from)
                }
                break
            case "toolcallinprogress":
                if (params?.onToolCallInProgress) {
                    params.onToolCallInProgress(JSON.parse(msg), from)
                }
                break
            case "promptprocessingprogress":
                if (params?.onPromptProcessingProgress) {
                    params.onPromptProcessingProgress(JSON.parse(msg), from)
                }
                break
            case "toolcalltoken":
                if (params?.onToolCallToken) {
                    params.onToolCallToken(msg, from)
                }
                break
            case "toolsturnstart":
                if (params?.onToolsTurnStart) {
                    params.onToolsTurnStart(JSON.parse(msg), from)
                }
                break
            case "toolsturnend":
                if (params?.onToolsTurnEnd) {
                    params.onToolsTurnEnd(JSON.parse(msg), from)
                }
                break
            case "toolcall":
                if (params?.onToolCall) {
                    const payload = JSON.parse(msg);
                    params.onToolCall(payload.tc, payload.type, payload.from)
                }
                break
            case "toolcallend":
                if (params?.onToolCallEnd) {
                    //console.log("WS TCE", msg);
                    const m = msg.split("<|xtool_call_id|>");
                    const payload = JSON.parse(m[0]);
                    const content = m[1];
                    //console.log("WS TCP", tc);
                    params.onToolCallEnd(payload.tc, content, payload.type, payload.from)
                }
                break
            case "toolcallconfirm":
                //console.log("WS TCC", params?.onConfirmToolUsage);
                if (params?.onConfirmToolUsage) {
                    const tm = JSON.parse(msg) as ToolCallSpec;
                    //console.log("WS TM", tm);
                    params.onConfirmToolUsage(tm).then(c => {
                        const m: WsClientMsg = {
                            type: "system",
                            command: "confirmtool",
                            payload: { confirm: c, id: tm.id }
                        }
                        //console.log("WS CCM", m);
                        _sendMsg(JSON.stringify(m))
                    })
                }
                break
            case "endemit":
                if (params?.onEndEmit) {
                    const m = JSON.parse(msg) as InferenceResult;
                    params.onEndEmit(m, from)
                }
                break
            case "finalresult":
                //console.log("FINAL RES", msg);
                const history = JSON.parse(msg) as Array<HistoryTurn>;
                //console.log("HIST", history);
                if (params?.onTurnEnd) {
                    params.onTurnEnd(history, from)
                }
                break
            default:
                throw new Error(`unknown message type ${type}`)
        }
    };

    ws.onclose = function(event) {
        console.log('Disconnected from WebSocket server');
    };

    ws.onerror = function(error) {
        /*if (params?.onError) {
            params.onError(error, "websockets server")
        }*/
        console.error('WebSocket error:', error);
    };

    const _sendMsg = (m: string, t = 1000) => {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(m);
        } else {
            console.warn('Cannot send message - not connected');
            console.log("Trying to reconnect ...");
            if (t < 5000) {
                t = t + 500;
            }
            setTimeout(() => {
                _sendMsg(m);
            }, t);
        }
    }

    const _executeFeature = (name: string, feat: FeatureType, payload: any, options: Record<string, any> = {}) => {
        const cmd: WsClientMsg = {
            type: "command",
            command: name,
            feature: feat,
            payload: payload,
            options: options,
        };
        //console.log("WS EXEC FEAT OPTS", options);
        //console.log("WS EXEC FEAT P", payload);
        _sendMsg(JSON.stringify(cmd));
    };

    const executeWorkflow = (
        name: string, payload: any, options: Record<string, any> = {}
    ) => _executeFeature(name, "workflow", payload, options);

    const executeAgent = (
        name: string, payload: any, options: Record<string, any> = {}
    ) => _executeFeature(name, "agent", payload, options);

    const cancel = async () => {
        const cmd: WsClientMsg = {
            type: "system",
            command: "stop",
        };
        _sendMsg(JSON.stringify(cmd));
    }

    const pause = () => {
        const cmd: WsClientMsg = {
            type: "system",
            command: "pause",
        };
        _sendMsg(JSON.stringify(cmd));
    }

    const endPause = () => {
        const cmd: WsClientMsg = {
            type: "system",
            command: "endpause",
        };
        //console.log("WS SEND END PAUSE", cmd);
        _sendMsg(JSON.stringify(cmd));
    }

    return {
        executeWorkflow,
        executeAgent,
        cancel,
        onToken: params.onToken,
        onToolCall: params.onToolCall,
        onToolCallEnd: params.onToolCallEnd,
        onError: params.onError,
        onConfirmToolUsage: params.onConfirmToolUsage,
        pause,
        endPause,
    }
}

export {
    useWsServer,
}