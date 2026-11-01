// @types/bun 1.4.4 与 @types/node 24 的 DOM/undici 全局类型冲突（Request/HeadersInit/ReadableStream），
// 这里只声明 Server 实际用到的 Bun.password，避免把整套 Bun 全局类型带进 Node 的编译环境。
declare const Bun: {
  password: {
    hash(
      password: string,
      options?: { algorithm?: 'argon2id'; memoryCost?: number; timeCost?: number },
    ): Promise<string>
    verify(password: string, hash: string): Promise<boolean>
  }
}
