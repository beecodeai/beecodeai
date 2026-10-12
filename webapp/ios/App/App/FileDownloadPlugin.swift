import Capacitor
import Foundation
import UIKit

@objc(FileDownloadPlugin)
public class FileDownloadPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentInteractionControllerDelegate {
    public let identifier = "FileDownloadPlugin"
    public let jsName = "FileDownload"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openSavedFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareSavedFile", returnType: CAPPluginReturnPromise),
    ]

    // UIDocumentInteractionController 必须强引用，否则会立即释放、菜单不弹。
    private var documentController: UIDocumentInteractionController?

    private func fileURL(_ call: CAPPluginCall) -> URL? {
        guard let uri = call.getString("uri"), !uri.isEmpty else {
            call.reject("uri is required")
            return nil
        }
        if let url = URL(string: uri), url.isFileURL {
            return url
        }
        return URL(fileURLWithPath: uri.replacingOccurrences(of: "file://", with: ""))
    }

    @objc func openSavedFile(_ call: CAPPluginCall) {
        guard let url = fileURL(call) else { return }
        DispatchQueue.main.async {
            guard let view = self.bridge?.viewController?.view else {
                call.reject("no view controller")
                return
            }
            let controller = UIDocumentInteractionController(url: url)
            controller.delegate = self
            self.documentController = controller
            if !controller.presentPreview(animated: true) {
                // 没有可预览的应用时退回系统打开方式。
                controller.presentOptionsMenu(from: view.bounds, in: view, animated: true)
            }
            call.resolve()
        }
    }

    @objc func shareSavedFile(_ call: CAPPluginCall) {
        guard let url = fileURL(call) else { return }
        DispatchQueue.main.async {
            guard let view = self.bridge?.viewController?.view else {
                call.reject("no view controller")
                return
            }
            let activity = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            // iPad 必须给 popover 锚点，否则崩溃。
            activity.popoverPresentationController?.sourceView = view
            activity.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 0, height: 0)
            activity.popoverPresentationController?.permittedArrowDirections = []
            self.bridge?.viewController?.present(activity, animated: true)
            call.resolve()
        }
    }

    // presentPreview 依赖 delegate 提供承载的 view controller，否则不会预览。
    public func documentInteractionControllerViewControllerForPreview(
        _ controller: UIDocumentInteractionController
    ) -> UIViewController {
        return self.bridge?.viewController ?? UIViewController()
    }
}