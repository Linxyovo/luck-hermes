/** v0.3 将在主进程实现本机驱动。渲染层没有密钥或执行权限。 */
export interface AiEngineProvider {
  readonly id: 'antigravity' | 'openai-compatible'
  execute(prompt: string, signal: AbortSignal): Promise<string>
}
