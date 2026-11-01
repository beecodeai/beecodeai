declare const Bun: {
  password: {
    hash(
      password: string,
      options?: { algorithm?: 'argon2id'; memoryCost?: number; timeCost?: number },
    ): Promise<string>
    verify(password: string, hash: string): Promise<boolean>
  }
}
