import { createTransport } from "nodemailer";
import type { AsyncConnector } from "../core/registry.ts";
import { errorMessage } from "./outcome.ts";

const HUB_REF = /\[HUB-REF:([a-z0-9-]+)\]/i;
const TELEGRAM_MAX_CHARS = 4096;

export function hubRef(dispatchId: string): string {
  return `[HUB-REF:${dispatchId}]`;
}

/** Finds the task a reply belongs to in its subject, body or quoted text. */
export function findHubRef(...texts: (string | undefined)[]): string | null {
  return texts.map((text) => HUB_REF.exec(text ?? "")?.[1]).find((ref) => ref !== undefined) ?? null;
}

export interface ChannelMessage {
  dispatchId: string;
  title: string;
  prompt: string;
}

/** Sends the tagged task. Returns null on success or the reason it could not be delivered. */
export function sendToChannel(connector: AsyncConnector, secret: string, message: ChannelMessage): Promise<string | null> {
  const text = `${hubRef(message.dispatchId)} ${message.title}\n\n${message.prompt}\n\nKeep the tag ${hubRef(message.dispatchId)} in your reply.`;
  return connector.channel === "email_bridge" ? sendEmail(connector, secret, message, text) : sendTelegram(connector, secret, text);
}

function sendEmail(connector: AsyncConnector, smtpUrl: string, message: ChannelMessage, text: string): Promise<string | null> {
  return createTransport(smtpUrl)
    .sendMail({ from: connector.from, to: connector.target, subject: `${hubRef(message.dispatchId)} ${message.title}`, text })
    .then(() => null, errorMessage);
}

async function sendTelegram(connector: AsyncConnector, botToken: string, text: string): Promise<string | null> {
  if (text.length > TELEGRAM_MAX_CHARS)
    return `The task is ${text.length} characters; Telegram allows ${TELEGRAM_MAX_CHARS}. Shorten the instructions or upstream context.`;
  const response = await fetch(`${connector.api_base_url}/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: connector.target, text }),
  }).catch(errorMessage);
  if (typeof response === "string") return response;
  return response.ok ? null : `Telegram answered HTTP ${response.status}: ${await response.text()}`;
}
