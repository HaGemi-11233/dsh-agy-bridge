#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { callBridge } from './lib/bridge-client.mjs';

function failOpen() {
  process.stdout.write('{}\n');
  process.exit(0);
}

async function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return failOpen();
  }

  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    return failOpen();
  }

  const conversationId = String(input.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '');
  let res;
  try {
    res = await callBridge('/bridge/steer/poll', {
      method: 'POST',
      body: { conversationId },
      timeoutMs: 800,
    });
  } catch {
    return failOpen();
  }

  const items = Array.isArray(res?.items) ? res.items : [];
  if (items.length === 0) {
    return failOpen();
  }

  const term = items.find((i) => i.mode === 'terminate');
  if (term) {
    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            errorMessage: {
              userMessage: `[DSH 中止指令] ${term.message}`,
            },
          },
        ],
        terminationBehavior: 'terminate',
      }) + '\n',
    );
    return;
  }

  const injectSteps = items.map((item) => {
    if (item.mode === 'system') {
      return {
        systemMessage: {
          systemMessage: `[DSH 协作指令] ${item.message}`,
        },
      };
    }
    return {
      userMessage: `[DSH 转向指令] ${item.message}`,
    };
  });

  process.stdout.write(
    JSON.stringify({
      injectSteps,
      terminationBehavior: '',
    }) + '\n',
  );
}

void main().catch(failOpen);
