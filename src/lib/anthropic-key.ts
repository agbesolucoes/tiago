import type { Env } from "../env";

/** Chave como foi colada no painel, sem espaços, quebras de linha ou aspas em volta. */
export function anthropicKey(env: Env) {
  return (env.ANTHROPIC_API_KEY ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
}

/** Descreve a chave sem revelar o segredo, para a mensagem de erro ajudar a achar o problema. */
export function describeKey(env: Env) {
  const key = anthropicKey(env);
  const shape = key.startsWith("sk-ant-api") ? "formato de chave de API ok" : key.startsWith("sk-ant-") ? "começa com sk-ant- mas não é chave de API (sk-ant-api…)" : "não começa com sk-ant-api";
  return `${shape}, ${key.length} caracteres`;
}
