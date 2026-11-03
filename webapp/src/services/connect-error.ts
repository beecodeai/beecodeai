/** 地址/健康检查失败：错误应挂在服务器地址字段下，而不是密码下。 */
export class ServerAddressError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ServerAddressError'
  }
}
