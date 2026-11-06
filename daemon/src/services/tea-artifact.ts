/**
 * tea 官方制品清单：版本、上游文件名与 sha256 是唯一真源。
 *
 * 44355 之后 tea 不再随 Server 镜像/离线包发布，daemon 只从 Gitea 官方
 * dl.gitea.com 取固定版本；完全离线环境不支持自动安装，需手工安装。
 * 升版本时文件名与 sha256 必须一起更新，sha256 以官方 .sha256 文件为准。
 */
const TEA_VERSION = '0.16.0'
const TEA_DOWNLOAD_BASE = `https://dl.gitea.com/tea/${TEA_VERSION}`

export interface TeaArtifact {
  /** 上游发布的文件名（含版本号）。 */
  file: string
  sha256: string
  /** 官方下载地址。 */
  url: string
}

// 下列 sha256 是 dl.gitea.com 官方 .sha256 公布的校验值，用于校验下载结果；不是密钥。
// 行尾 gitleaks:allow 是 gitleaks 的行级忽略：该行不再报告密钥命中。
const TEA_ARTIFACTS: Readonly<Record<string, { file: string; sha256: string }>> = {
  'linux-x64': {
    file: 'tea-0.16.0-linux-amd64',
    sha256: '9c142c8a0b31485eea2387031c1c404f12b7141075eb4ffbd7ced49441590636', // gitleaks:allow
  },
  'linux-arm64': {
    file: 'tea-0.16.0-linux-arm64',
    sha256: '0e14a036322eeb1fc55e266acafeb8490e523ed99f9232034ae74861e2339879', // gitleaks:allow
  },
  'darwin-x64': {
    file: 'tea-0.16.0-darwin-amd64',
    sha256: '792fd7866a79ebb74d6cdbc01af0d8263e1814a0354911cf1e210fbec16f5bfb', // gitleaks:allow
  },
  'darwin-arm64': {
    file: 'tea-0.16.0-darwin-arm64',
    sha256: 'f7f70f57dac1616d17edc0d010469648222642bf3462e09c05bca26b38f3dfdb', // gitleaks:allow
  },
  'win32-x64': {
    file: 'tea-0.16.0-windows-amd64.exe',
    sha256: '3f42442c77ed8fee218186376cb2bfdfc52a4d2d5ecbf08c5552a290d3d08fdd', // gitleaks:allow
  },
}

/** 按 platform/arch 取官方制品；不支持的组合返回 null（不猜 URL）。 */
export function teaArtifactFor(platform: NodeJS.Platform, arch: string): TeaArtifact | null {
  const artifact = TEA_ARTIFACTS[`${platform}-${arch}`]
  if (!artifact) return null
  return { ...artifact, url: `${TEA_DOWNLOAD_BASE}/${artifact.file}` }
}
