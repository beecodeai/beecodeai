import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8')

describe('iOS application configuration', () => {
  it('exposes Documents in Files and allows user-configured HTTP/WS servers', () => {
    const infoPlist = read('ios/App/App/Info.plist')

    expect(infoPlist).toMatch(/<key>UIFileSharingEnabled<\/key>\s*<true\/>/)
    expect(infoPlist).toMatch(/<key>LSSupportsOpeningDocumentsInPlace<\/key>\s*<true\/>/)
    expect(infoPlist).toMatch(/<key>NSAllowsArbitraryLoads<\/key>\s*<true\/>/)
    expect(infoPlist).toContain('<key>NSLocalNetworkUsageDescription</key>')
    expect(infoPlist).not.toContain('<string>armv7</string>')
  })

  it('bundles the Filesystem required-reason privacy manifest', () => {
    const privacyManifest = read('ios/App/PrivacyInfo.xcprivacy')
    const project = read('ios/App/App.xcodeproj/project.pbxproj')

    expect(privacyManifest).toContain('NSPrivacyAccessedAPICategoryFileTimestamp')
    expect(privacyManifest).toContain('<string>C617.1</string>')
    expect(project).toContain('PrivacyInfo.xcprivacy in Resources')
  })

  it('uses native file transfer and filesystem plugins without the share plugin', () => {
    const packageJson = JSON.parse(read('package.json')) as {
      dependencies: Record<string, string>
    }

    expect(packageJson.dependencies['@capacitor/ios']).toBeDefined()
    expect(packageJson.dependencies['@capacitor/file-transfer']).toBeDefined()
    expect(packageJson.dependencies['@capacitor/filesystem']).toBeDefined()
    expect(packageJson.dependencies['@capacitor/share']).toBeUndefined()
  })

  it('registers the Human Session Keychain plugin on the application bridge', () => {
    const bridgeController = read('ios/App/App/BridgeViewController.swift')
    const storyboard = read('ios/App/App/Base.lproj/Main.storyboard')
    const project = read('ios/App/App.xcodeproj/project.pbxproj')

    expect(bridgeController).toContain('final class BridgeViewController: CAPBridgeViewController')
    expect(bridgeController).toContain('super.capacitorDidLoad()')
    expect(bridgeController).toContain(
      'bridge?.registerPluginInstance(HumanSessionKeychainPlugin())',
    )
    expect(storyboard).toMatch(
      /customClass="BridgeViewController" customModule="App" customModuleProvider="target"/,
    )
    expect(project).toContain('BridgeViewController.swift in Sources')
  })
})
