# ACP 协议实测笔记（自动生成）

- 生成时间：2026-12-02T03:13:47.759Z
- 二进制：`C:\Users\<user>\AppData\Local\agy\bin\agy.exe`
- cwd：`<host-repo>\dsh-agy-bridge\`

## initialize

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "load_session": true,
    "promptCapabilities": {
      "image": true,
      "audio": false,
      "embeddedContext": true
    },
    "sessionCapabilities": {
      "resume": {},
      "close": {},
      "load": {},
      "list": {},
      "additionalDirectories": {}
    },
    "session_capabilities": {
      "resume": {},
      "close": {},
      "load": {},
      "list": {},
      "additionalDirectories": {}
    },
    "mcpCapabilities": {
      "http": true
    },
    "mcp_capabilities": {
      "http": true
    },
    "auth": {
      "logout": {}
    },
    "_meta": {
      "antigravity": {
        "tier": true,
        "systemPrompt": {
          "append": true
        }
      }
    }
  },
  "agentInfo": {
    "name": "Antigravity ACP Server",
    "version": "1.5.21"
  },
  "authMethods": [
    {
      "id": "oauth-personal",
      "name": "Log in with Google",
      "description": "Log in with your Google account"
    },
    {
      "id": "oauth-business",
      "name": "Log in with Gemini Enterprise",
      "description": "Log in with your Gemini Enterprise account"
    },
    {
      "id": "gemini-api-key",
      "name": "Gemini API key",
      "description": "Use an API key with Gemini Developer API"
    },
    {
      "id": "agent-platform",
      "name": "Gemini Enterprise Agent Platform",
      "description": "Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials"
    }
  ]
}
```

## session/new

```json
{
  "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
  "models": {
    "availableModels": [
      {
        "modelId": "gemini-4-neon-high",
        "name": "Gemini 4 Neon (High)"
      },
      {
        "modelId": "gemini-4-neon-xhigh",
        "name": "Gemini 4 Neon (XHigh)"
      },
      {
        "modelId": "gemini-4-neon-medium",
        "name": "Gemini 4 Neon (Medium)"
      },
      {
        "modelId": "gemini-4-neon-low",
        "name": "Gemini 4 Neon (Low)"
      },
      {
        "modelId": "gemini-4-carbon-medium",
        "name": "Gemini 4 Carbon (Medium)"
      },
      {
        "modelId": "gemini-4-carbon-high",
        "name": "Gemini 4 Carbon (High)"
      },
      {
        "modelId": "gemini-4-carbon-low",
        "name": "Gemini 4 Carbon (Low)"
      },
      {
        "modelId": "gemini-4-hydrogen-high",
        "name": "Gemini 4 Hydrogen (High)"
      },
      {
        "modelId": "gemini-4-hydrogen-xhigh",
        "name": "Gemini 4 Hydrogen (XHigh)"
      },
      {
        "modelId": "gemini-4-hydrogen-medium",
        "name": "Gemini 4 Hydrogen (Medium)"
      },
      {
        "modelId": "gemini-4-hydrogen-low",
        "name": "Gemini 4 Hydrogen (Low)"
      },
      {
        "modelId": "gemini-pro-orchestrator-neon",
        "name": "Orchestrator (Neon)"
      },
      {
        "modelId": "gemini-pro-orchestrator",
        "name": "Orchestrator (Carbon)"
      },
      {
        "modelId": "gemini-pro-orchestrator-argon",
        "name": "Orchestrator (Argon)"
      },
      {
        "modelId": "claude-opus-5-5-low",
        "name": "Claude Opus 5.5 (Low)"
      },
      {
        "modelId": "claude-opus-5-5-medium",
        "name": "Claude Opus 5.5 (Medium)"
      },
      {
        "modelId": "claude-opus-5-5-high",
        "name": "Claude Opus 5.5 (High)"
      },
      {
        "modelId": "claude-sonnet-5-5-low",
        "name": "Claude Sonnet 5.5 (Low)"
      },
      {
        "modelId": "claude-sonnet-5-5-medium",
        "name": "Claude Sonnet 5.5 (Medium)"
      },
      {
        "modelId": "claude-sonnet-5-5-high",
        "name": "Claude Sonnet 5.5 (High)"
      }
    ],
    "currentModelId": "gemini-4-neon-high"
  },
  "modes": {
    "currentModeId": "default",
    "availableModes": [
      {
        "id": "default",
        "name": "Default",
        "description": "Ask before edits and commands, per your permission settings."
      },
      {
        "id": "accept-edits",
        "name": "Accept edits",
        "description": "Approve file edits in the workspace without asking."
      },
      {
        "id": "auto",
        "name": "Auto",
        "description": "Approve edits and safe commands; ask before irreversible actions."
      },
      {
        "id": "plan",
        "name": "Plan",
        "description": "Plan carefully before executing a task."
      }
    ]
  },
  "configOptions": [
    {
      "id": "model",
      "name": "Model",
      "category": "model",
      "type": "select",
      "currentValue": "gemini-4-neon",
      "options": [
        {
          "value": "gemini-4-neon",
          "name": "Gemini 4 Neon"
        },
        {
          "value": "gemini-4-carbon",
          "name": "Gemini 4 Carbon"
        },
        {
          "value": "gemini-4-hydrogen",
          "name": "Gemini 4 Hydrogen"
        },
        {
          "value": "gemini-pro-orchestrator-neon",
          "name": "Orchestrator (Neon)"
        },
        {
          "value": "gemini-pro-orchestrator",
          "name": "Orchestrator (Carbon)"
        },
        {
          "value": "gemini-pro-orchestrator-argon",
          "name": "Orchestrator (Argon)"
        },
        {
          "value": "claude-opus-5-5",
          "name": "Claude Opus 5.5"
        },
        {
          "value": "claude-sonnet-5-5",
          "name": "Claude Sonnet 5.5"
        }
      ]
    },
    {
      "id": "thought_level",
      "name": "Thinking Level",
      "category": "thought_level",
      "type": "select",
      "currentValue": "high",
      "options": [
        {
          "value": "low",
          "name": "Low"
        },
        {
          "value": "medium",
          "name": "Medium"
        },
        {
          "value": "high",
          "name": "High"
        },
        {
          "value": "xhigh",
          "name": "Extra"
        }
      ]
    },
    {
      "id": "mode",
      "name": "Mode",
      "category": "mode",
      "type": "select",
      "currentValue": "default",
      "options": [
        {
          "value": "default",
          "name": "Default",
          "description": "Ask before edits and commands, per your permission settings."
        },
        {
          "value": "accept-edits",
          "name": "Accept edits",
          "description": "Approve file edits in the workspace without asking."
        },
        {
          "value": "auto",
          "name": "Auto",
          "description": "Approve edits and safe commands; ask before irreversible actions."
        },
        {
          "value": "plan",
          "name": "Plan",
          "description": "Plan carefully before executing a task."
        }
      ]
    }
  ],
  "_meta": {
    "antigravity": {
      "tier": {
        "name": "Google AI Pro",
        "id": "g1-pro-tier",
        "upgradeUri": "https://antigravity.google/g1-upgrade"
      }
    }
  }
}
```

## session/prompt（普通）

```json
{
  "result": {
    "stopReason": "end_turn",
    "usage": {
      "inputTokens": 16117,
      "outputTokens": 29,
      "cachedReadTokens": 0,
      "cachedWriteTokens": 0,
      "thoughtTokens": 25,
      "totalTokens": 16146
    }
  },
  "updateCount": 5
}
```

## session/update 事件种类与样本

```json
{
  "kinds": {
    "available_commands_update": 1,
    "usage_update": 4,
    "session_info_update": 1,
    "agent_message_chunk": 2,
    "tool_call": 1,
    "tool_call_update": 1
  },
  "samples": [
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "available_commands_update",
          "availableCommands": [
            {
              "name": "goal",
              "description": "Run until the specified goal is completely finished."
            },
            {
              "name": "compact",
              "description": "Compact the conversation now (summarize history to free up the context window)."
            },
            {
              "name": "schedule",
              "description": "Run an instruction on a recurring schedule or as a one-time timer."
            },
            {
              "name": "browser",
              "description": "Invoke a browser agent for web tasks."
            },
            {
              "name": "plan",
              "description": "Plan carefully before executing a task."
            },
            {
              "name": "grill-me",
              "description": "Interview me to align on a plan."
            },
            {
              "name": "teamwork",
              "description": "Invoke a team of agents to autonomously tackle large projects."
            },
            {
              "name": "learn",
              "description": "Reflect on recent successes or corrections to capture reusable skills or rules."
            },
            {
              "name": "boost",
              "description": "Invoke the Boost multi-agent orchestrator for complex tasks."
            },
            {
              "name": "agy-customizations",
              "description": "Comprehensive guide and reference for the Antigravity Customization System. Use to explain how customizations work, their loading priority, discovery mechanisms, and to guide the creation of skills, rules, plugins, hooks, and MCP servers."
            },
            {
              "name": "antigravity-guide",
              "description": "Provides a comprehensive guide, quick reference, and sitemap for Google Antigravity (AGY), including the Antigravity CLI (agy), Antigravity 2.0, Antigravity IDE, Python SDK, slash commands, keybindings, and customizations (skills, rules, MCP, sidecars). Activate this skill when the user asks questions about how to use, configure, or customize Antigravity, AGY, the agy CLI, the Antigravity IDE, or Antigravity 2.0."
            },
            {
              "name": "archify",
              "description": "Create validated architecture, workflow, sequence, data-flow, lifecycle/state, ERD, class, tree, timeline, and waterfall diagrams as explorable standalone HTML with dark/light themes, motion and image/SVG/WebM export. Accept requirements or Mermaid; inspect repository evidence for code-backed diagrams. Use when visualizing systems, API calls, pipelines, schemas, histories, timings, or everyday steps, parts, relationships and states. Also turn an answer into a one-page explainer, with the conclusion first, structured panels, native diagrams and charts, when the user asks for a page, an explainer or an answer to share (做成一页, 用页面讲), or proactively when the user's rules opt in with an [archify explainer: ...] line. Not for dashboards."
            },
            {
              "name": "cross-workspace-hub",
              "description": "在多个 DSH 工作区之间共享规章制度、投递消息与任务交接（cw_* 工具 + 全局 Hub）。当需要跨工作区协作、通知其他项目、接手他人任务、沉淀全局规范或查看未读消息时使用。"
            },
            {
              "name": "gemini-relay",
              "description": "通过本机中继调用 Google Gemini（免费档 flash-lite）做写作、改写、批量文案生成；也用于检查中继链路与生成队列的健康状态。当任务需要 Gemini 能力、需要长文批处理、或需要排查「为什么连不上 Gemini」时使用。"
            },
            {
              "name": "google-antigravity-sdk",
              "description": "Design, implement, and debug autonomous AI agents and multi-agent systems using the Google Antigravity (AGY) SDK. ACTIVATE this skill when the user wants to create, configure, or orchestrate Google Antigravity agents."
            },
            {
              "name": "reverse-engineer-anything",
              "description": "Reverse engineer native, managed, Electron/JavaScript, packaged, firmware, and browser targets with REA. Use shipped-artifact or requested runtime evidence to explain features, compare versions, decompile code, or guide a reconstruction. Skip REA for ordinary source-repository architecture analysis."
            },
            {
              "name": "run-workflow",
              "description": "How to write and run a dynamic workflow script with the `run_workflow` tool: a Python script that orchestrates many agents with `agent`, `parallel`, `pipeline`, and `phase`. Use when a task splits into many independent or staged pieces of agent work (fan out over files, modules, bugs, or review angles, then aggregate), or when the user asks for a workflow. Don't use for a single delegated task (use a subagent) or for legacy workflow files (see migrate-workflows)."
            },
            {
              "name": "swarm",
              "description": "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task, each in its own conversation, collaborating through a shared message board. Use when the work splits into pieces that can be done at the same time, or when a second pair of eyes should check the first pair's work."
            }
          ]
        }
      }
    },
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "usage_update",
          "used": 0,
          "size": 1048576
        }
      }
    },
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "session_info_update",
          "title": "Probe Ok Response"
        }
      }
    },
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "agent_message_chunk",
          "content": {
            "type": "text",
            "text": "PROBE_OK"
          }
        }
      }
    },
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "usage_update",
          "used": 16146,
          "size": 1048576
        }
      }
    },
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "usage_update",
          "used": 16390,
          "size": 1048576
        }
      }
    },
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "tool_call",
          "toolCallId": "call_11585345308095236437",
          "name": "write_file",
          "args": {
            "Content": "OK",
            "Overwrite": true,
            "Path": "C:\\Users\\<user>\\AppData\\Local\\Temp\\acp-probe-lQnQuJ\\probe.txt"
          },
          "status": "in_progress",
          "kind": "edit",
          "title": "File C:/Users/<user>/AppData/Local/Temp/acp-probe-lQnQuJ/probe.txt",
          "locations": [
            {
              "path": "C:\\Users\\<user>\\AppData\\Local\\Temp\\acp-probe-lQnQuJ\\probe.txt"
            }
          ],
          "rawInput": {
            "Content": "OK",
            "Overwrite": true,
            "Path": "C:\\Users\\<user>\\AppData\\Local\\Temp\\acp-probe-lQnQuJ\\probe.txt"
          }
        }
      }
    },
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "tool_call_update",
          "toolCallId": "call_11585345308095236437",
          "name": "write_file",
          "args": {
            "Content": "OK",
            "Overwrite": true,
            "Path": "C:\\Users\\<user>\\AppData\\Local\\Temp\\acp-probe-lQnQuJ\\probe.txt"
          },
          "status": "completed",
          "kind": "edit",
          "title": "File /C:/Users/<user>/AppData/Local/Temp/acp-probe-lQnQuJ/probe.txt",
          "locations": [
            {
              "path": "/C:/Users/<user>/AppData/Local/Temp/acp-probe-lQnQuJ/probe.txt"
            }
          ],
          "rawInput": {
            "Content": "OK",
            "Overwrite": true,
            "Path": "C:\\Users\\<user>\\AppData\\Local\\Temp\\acp-probe-lQnQuJ\\probe.txt"
          },
          "rawOutput": {},
          "content": [
            {
              "type": "diff",
              "path": "/C:/Users/<user>/AppData/Local/Temp/acp-probe-lQnQuJ/probe.txt",
              "newText": "OK"
            }
          ]
        }
      }
    },
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "agent_message_chunk",
          "content": {
            "type": "text",
            "text": "DONE"
          }
        }
      }
    },
    {
      "jsonrpc": "2.0",
      "method": "session/update",
      "params": {
        "sessionId": "e9f4405f-4a1f-4a23-bfec-f785dfa3aab9",
        "update": {
          "sessionUpdate": "usage_update",
          "used": 16484,
          "size": 1048576
        }
      }
    }
  ]
}
```

## 权限回调 session/request_permission

```json
null
```

## 写文件权限任务结果

```json
{
  "result": {
    "stopReason": "end_turn",
    "usage": {
      "inputTokens": 4462,
      "outputTokens": 135,
      "cachedReadTokens": 28277,
      "cachedWriteTokens": 0,
      "thoughtTokens": 76,
      "totalTokens": 32874
    }
  },
  "target": "C:\\Users\\<user>\\AppData\\Local\\Temp\\acp-probe-lQnQuJ\\probe.txt",
  "created": true
}
```

## session/cancel

```json
{
  "sentAs": "notification",
  "promptSettled": {
    "ok": true,
    "v": {
      "stopReason": "cancelled"
    }
  }
}
```

## session/close

```json
{}
```

## agent → client 请求清单

```json
[]
```

## stderr 尾部

```text
(empty)
```

## 进程退出

```json
null
```

## 工程结论（人工整理，供 Phase 2 直接引用）

1. **传输**：NDJSON JSON-RPC 2.0；`agy acp --process-per-session --add-dir <cwd>`。
2. **建会话**：`session/new {cwd, mcpServers:[]}` → `sessionId`；把 ACP `sessionId` 直接作为 `conversationId` 返回给调用方，多轮时 `session/resume {sessionId,cwd,mcpServers:[]}`（实测跨进程可用）。
3. **切模型**：`session/set_model {sessionId, modelId}`（用带 effort 的 modelId，如 `gemini-4-hydrogen-medium`）；`session/set_config_option` 是族级，不优先。
4. **取消**：`session/cancel` 是**通知**（无 id），实测 0.8s 内 `session/prompt` 以 `stopReason:"cancelled"` 结束。
5. **关闭**：`session/close {sessionId}` → `{}`。
6. **流事件**：`agent_message_chunk.content.text`、`agent_thought_chunk`、`tool_call`/`tool_call_update`、`usage_update {used,size}`、`session_info_update {title}`、`available_commands_update`。
7. **用量**：`session/prompt` 结果自带 `usage {inputTokens,outputTokens,cachedReadTokens,cachedWriteTokens,thoughtTokens,totalTokens}`。
8. **权限回调**：本机 TURBO 预设下实测不触发；驱动仍须实现 `session/request_permission` → `{outcome:{outcome:'selected',optionId}}` / `{outcome:{outcome:'cancelled'}}`，按 option.kind 选择。
