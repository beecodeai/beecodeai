import Capacitor
import Foundation
import Security

@objc(HumanSessionKeychainPlugin)
public class HumanSessionKeychainPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "HumanSessionKeychainPlugin"
    public let jsName = "HumanSessionKeychain"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "set", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
    ]

    private let service = "com.beecodeai.app.human-session"

    private func query(_ account: String) -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    @objc func get(_ call: CAPPluginCall) {
        guard let account = call.getString("account") else {
            call.reject("account is required")
            return
        }
        var request = query(account)
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound {
            call.resolve(["value": NSNull()])
            return
        }
        guard status == errSecSuccess, let data = result as? Data,
              let value = String(data: data, encoding: .utf8) else {
            call.reject("Keychain read failed", nil, nil, ["status": status])
            return
        }
        call.resolve(["value": value])
    }

    @objc func set(_ call: CAPPluginCall) {
        guard let account = call.getString("account"), let value = call.getString("value") else {
            call.reject("account and value are required")
            return
        }
        let data = Data(value.utf8)
        let updateStatus = SecItemUpdate(
            query(account) as CFDictionary,
            [kSecValueData as String: data] as CFDictionary
        )
        if updateStatus == errSecItemNotFound {
            var item = query(account)
            item[kSecValueData as String] = data
            let addStatus = SecItemAdd(item as CFDictionary, nil)
            guard addStatus == errSecSuccess else {
                call.reject("Keychain write failed", nil, nil, ["status": addStatus])
                return
            }
        } else if updateStatus != errSecSuccess {
            call.reject("Keychain write failed", nil, nil, ["status": updateStatus])
            return
        }
        call.resolve()
    }

    @objc func remove(_ call: CAPPluginCall) {
        guard let account = call.getString("account") else {
            call.reject("account is required")
            return
        }
        let status = SecItemDelete(query(account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            call.reject("Keychain delete failed", nil, nil, ["status": status])
            return
        }
        call.resolve()
    }
}
