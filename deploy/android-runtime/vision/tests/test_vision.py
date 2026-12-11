import base64
import io
import json
import os
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import control  # noqa: E402
from geometry import ccl, iou, merge_boxes, row_groups  # noqa: E402
import icons  # noqa: E402
import screenshot  # noqa: E402
import tree  # noqa: E402


def session_context(agent_id=75, task_id=45355):
    payload = json.dumps({"agentId": agent_id, "taskId": task_id}).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


class ControlTest(unittest.TestCase):
    def test_holder_from_context(self):
        self.assertEqual(
            control.holder_from_context({"BEECODEAI_SESSION_CONTEXT": session_context()}),
            "agent-75/task-45355",
        )

    def test_holder_requires_context(self):
        with self.assertRaises(control.ControlError) as caught:
            control.holder_from_context({})
        self.assertEqual(caught.exception.exit_code, control.EXIT_ENV)

    def test_holder_rejects_bad_payload(self):
        missing_task = base64.urlsafe_b64encode(b'{"agentId":75}').decode("ascii").rstrip("=")
        with self.assertRaises(control.ControlError):
            control.holder_from_context({"BEECODEAI_SESSION_CONTEXT": missing_task})
        with self.assertRaises(control.ControlError):
            control.holder_from_context({"BEECODEAI_SESSION_CONTEXT": "!!!"})

    def test_read_discovery_missing(self):
        with tempfile.TemporaryDirectory() as home:
            with self.assertRaises(control.ControlError) as caught:
                control.read_discovery({"HOME": home})
            self.assertEqual(caught.exception.exit_code, control.EXIT_ENV)
            self.assertIn("local-control.json", str(caught.exception))

    def test_read_discovery_rejects_incomplete(self):
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, ".beecodeai"))
            with open(os.path.join(home, ".beecodeai", "local-control.json"), "w", encoding="utf-8") as handle:
                json.dump({"controlPort": 1}, handle)
            with self.assertRaises(control.ControlError):
                control.read_discovery({"HOME": home})

    def test_resolve_target_physical_skips_control(self):
        self.assertIsNone(control.resolve_target(True, {"HOME": "/nonexistent"}))

    def test_resolve_target_without_screen_reads_physical(self):
        state = {"displayId": None, "holder": None, "workDir": "/data/local/tmp/x"}
        self.addCleanup(setattr, control, "display_state", control.display_state)
        control.display_state = lambda env=None: state
        self.assertIsNone(control.resolve_target(False, {"BEECODEAI_SESSION_CONTEXT": session_context()}))

    def test_resolve_target_owned_by_self(self):
        state = {"displayId": 4, "holder": "agent-75/task-45355", "workDir": "/data/local/tmp/x"}
        self.addCleanup(setattr, control, "display_state", control.display_state)
        control.display_state = lambda env=None: state
        self.assertEqual(
            control.resolve_target(False, {"BEECODEAI_SESSION_CONTEXT": session_context()}),
            state,
        )

    def test_resolve_target_busy(self):
        state = {"displayId": 4, "holder": "agent-1/task-2", "workDir": "/data/local/tmp/x"}
        self.addCleanup(setattr, control, "display_state", control.display_state)
        control.display_state = lambda env=None: state
        with self.assertRaises(control.ControlError) as caught:
            control.resolve_target(False, {"BEECODEAI_SESSION_CONTEXT": session_context()})
        self.assertEqual(caught.exception.exit_code, control.EXIT_BUSY)
        self.assertIn("agent-1/task-2", str(caught.exception))


class FakeResult:
    def __init__(self, returncode=0, stdout=b"", stderr=b""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class VirtualScreenTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.environ.pop, "ANDROID_SERIAL", None)
        os.environ["ANDROID_SERIAL"] = "127.0.0.1:5555"

    def test_tree_requires_device_control(self):
        os.environ.pop("ANDROID_SERIAL", None)
        with self.assertRaises(RuntimeError) as caught:
            tree.dump_display(4, "/data/local/tmp/x")
        self.assertIn("设备控制未连接", str(caught.exception))

    def test_screenshot_writes_frame_from_control(self):
        buffer = io.BytesIO()
        Image.new("RGB", (12, 34), (1, 2, 3)).save(buffer, "PNG")
        payload = buffer.getvalue()
        self.addCleanup(setattr, control, "frame", control.frame)
        control.frame = lambda holder, env=None: payload
        with tempfile.TemporaryDirectory() as directory:
            out_path = os.path.join(directory, "shot.png")
            path, width, height = screenshot.capture_display({"holder": "agent-75/task-45355"}, out_path)
            self.assertEqual((path, width, height), (out_path, 12, 34))
            with open(out_path, "rb") as handle:
                self.assertEqual(handle.read(), payload)

    def test_tree_dumps_by_display_id(self):
        xml = (
            b'<hierarchy rotation="0">'
            b'<node text="WLAN" content-desc="" class="android.widget.TextView" '
            b'clickable="false" scrollable="false" bounds="[0,0][100,100]" />'
            b"</hierarchy>"
        )
        calls = []
        jar = tempfile.NamedTemporaryFile(suffix=".jar", delete=False)
        jar.write(b"jar")
        jar.close()
        self.addCleanup(os.unlink, jar.name)

        def fake_run(args):
            calls.append(args)
            if args[0] == "exec-out":
                return FakeResult(stdout=xml)
            return FakeResult(stdout=b"OK (1 test)\n")

        self.addCleanup(setattr, tree, "_run", tree._run)
        self.addCleanup(setattr, tree, "_vtree_jar", tree._vtree_jar)
        tree._run = fake_run
        tree._vtree_jar = lambda: jar.name
        nodes = tree.dump_display(4, "/data/local/tmp/beecodeai/com.beecodeai.app/")

        self.assertEqual(nodes[0]["text"], "WLAN")
        self.assertEqual(nodes[0]["bounds"], [0, 0, 100, 100])
        remote_jar = "/data/local/tmp/beecodeai/com.beecodeai.app/vtree.jar"
        remote_out = "/data/local/tmp/beecodeai/com.beecodeai.app/vtree-4.xml"
        self.assertEqual(calls[0], ["push", jar.name, remote_jar])
        self.assertEqual(
            calls[1],
            [
                "shell", "uiautomator", "runtest", remote_jar,
                "-c", "com.beecodeai.vision.DisplayDump",
                "-e", "displayId", "4",
                "-e", "out", remote_out,
            ],
        )
        self.assertEqual(calls[2], ["exec-out", "cat", remote_out])
        self.assertEqual(calls[3], ["shell", "rm", "-f", remote_out])

    def test_tree_reports_unsupported_without_uiautomator(self):
        jar = tempfile.NamedTemporaryFile(suffix=".jar", delete=False)
        jar.write(b"jar")
        jar.close()
        self.addCleanup(os.unlink, jar.name)

        def fake_run(args):
            if args[0] == "push":
                return FakeResult()
            return FakeResult(returncode=127, stderr=b"/system/bin/sh: uiautomator: not found\n")

        self.addCleanup(setattr, tree, "_run", tree._run)
        self.addCleanup(setattr, tree, "_vtree_jar", tree._vtree_jar)
        tree._run = fake_run
        tree._vtree_jar = lambda: jar.name
        with self.assertRaises(RuntimeError) as caught:
            tree.dump_display(4, "/data/local/tmp/x")
        self.assertIn("当前系统不支持元素树", str(caught.exception))


class PhysicalTreeTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.environ.pop, "ANDROID_SERIAL", None)
        os.environ["ANDROID_SERIAL"] = "127.0.0.1:5555"

    def test_dump_uses_display_zero_on_android_13(self):
        calls = []
        self.addCleanup(setattr, tree, "_sdk_int", tree._sdk_int)
        self.addCleanup(setattr, tree, "dump_display", tree.dump_display)
        tree._sdk_int = lambda: 33
        tree.dump_display = lambda display_id, work_dir: calls.append((display_id, work_dir)) or []
        self.assertEqual(tree.dump(), [])
        self.assertEqual(calls, [(0, "/data/local/tmp")])

    def test_dump_uses_active_window_below_android_13(self):
        xml = b'<hierarchy><node text="WLAN" bounds="[0,0][100,100]" /></hierarchy>'
        calls = []

        def fake_run(args):
            calls.append(args)
            if args[0] == "exec-out":
                return FakeResult(stdout=xml)
            return FakeResult()

        self.addCleanup(setattr, tree, "_run", tree._run)
        self.addCleanup(setattr, tree, "_sdk_int", tree._sdk_int)
        self.addCleanup(setattr, tree, "dump_display", tree.dump_display)
        tree._run = fake_run
        tree._sdk_int = lambda: 32
        tree.dump_display = lambda *args: self.fail("Android 12 及更低版本不应走 vtree")
        nodes = tree.dump()
        self.assertEqual([node["text"] for node in nodes], ["WLAN"])
        self.assertEqual(calls[0], ["shell", "uiautomator", "dump", "--compressed", tree.REMOTE_PATH])
        self.assertEqual(calls[1], ["exec-out", "cat", tree.REMOTE_PATH])
        self.assertEqual(calls[2], ["shell", "rm", "-f", tree.REMOTE_PATH])

    def test_dump_display_reports_display_without_windows(self):
        jar = tempfile.NamedTemporaryFile(suffix=".jar", delete=False)
        jar.write(b"jar")
        jar.close()
        self.addCleanup(os.unlink, jar.name)

        def fake_run(args):
            if args[0] == "push":
                return FakeResult()
            return FakeResult(stdout=b"VTREE_NO_WINDOWS=0\n")

        self.addCleanup(setattr, tree, "_run", tree._run)
        self.addCleanup(setattr, tree, "_vtree_jar", tree._vtree_jar)
        tree._run = fake_run
        tree._vtree_jar = lambda: jar.name
        with self.assertRaises(RuntimeError) as caught:
            tree.dump_display(0, "/data/local/tmp")
        self.assertIn("没有可读取的窗口", str(caught.exception))



class AccessibilityFallbackTest(unittest.TestCase):
    def test_accessibility_capture_reads_endpoint(self):
        calls = []
        self.addCleanup(setattr, control, "_request", control._request)

        def fake_request(method, path, query=None, env=None, timeout=control.TIMEOUT_SECONDS):
            calls.append((method, path, timeout))
            return 200, b"png"

        control._request = fake_request
        self.assertEqual(control.accessibility_capture(), b"png")
        self.assertEqual(calls, [("GET", "/api/screen/accessibility/capture", 15)])

    def test_accessibility_error_keeps_code_and_message(self):
        self.addCleanup(setattr, control, "_request", control._request)
        control._request = lambda *args, **kwargs: (
            400,
            b'{"code":"ScreenAccessDisabled","message":"disabled"}',
        )
        with self.assertRaises(control.ControlError) as caught:
            control.accessibility_tree()
        self.assertEqual(caught.exception.exit_code, control.EXIT_ENV)
        self.assertIn("ScreenAccessDisabled", str(caught.exception))

    def test_screenshot_falls_back_to_accessibility(self):
        import contextlib
        import io
        import types

        import main

        with tempfile.TemporaryDirectory() as directory:
            out_path = os.path.join(directory, "shot.png")

            def fake_adb(path):
                raise RuntimeError("adb 没连上")

            def fake_accessibility(path):
                buffer = io.BytesIO()
                Image.new("RGB", (8, 9), (1, 2, 3)).save(buffer, "PNG")
                with open(path, "wb") as handle:
                    handle.write(buffer.getvalue())
                return path, 8, 9

            self.addCleanup(setattr, main.control, "resolve_target", main.control.resolve_target)
            self.addCleanup(setattr, main.screenshot, "capture", main.screenshot.capture)
            self.addCleanup(setattr, main.screenshot, "capture_accessibility", main.screenshot.capture_accessibility)
            main.control.resolve_target = lambda physical: None
            main.screenshot.capture = fake_adb
            main.screenshot.capture_accessibility = fake_accessibility
            stdout = io.StringIO()
            stderr = io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = main.command_screenshot(types.SimpleNamespace(physical=True, out=out_path))
            self.assertEqual(code, main.EXIT_OK)
            payload = json.loads(stdout.getvalue())
            self.assertEqual(payload["source"], "accessibility")
            self.assertIn("adb 没连上", stderr.getvalue())

    def test_screenshot_virtual_source(self):
        import contextlib
        import io
        import types

        import main

        with tempfile.TemporaryDirectory() as directory:
            out_path = os.path.join(directory, "shot.png")

            def fake_display(target, path):
                buffer = io.BytesIO()
                Image.new("RGB", (3, 4), (1, 2, 3)).save(buffer, "PNG")
                with open(path, "wb") as handle:
                    handle.write(buffer.getvalue())
                return path, 3, 4

            self.addCleanup(setattr, main.control, "resolve_target", main.control.resolve_target)
            self.addCleanup(setattr, main.screenshot, "capture_display", main.screenshot.capture_display)
            main.control.resolve_target = lambda physical: {"displayId": 4, "holder": "x", "workDir": "/tmp"}
            main.screenshot.capture_display = fake_display
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                code = main.command_screenshot(types.SimpleNamespace(physical=False, out=out_path))
            self.assertEqual(code, main.EXIT_OK)
            self.assertEqual(json.loads(stdout.getvalue())["source"], "virtual")

    def test_tree_falls_back_to_accessibility(self):
        import contextlib
        import io
        import types

        import main

        self.addCleanup(setattr, main.control, "resolve_target", main.control.resolve_target)
        self.addCleanup(setattr, main.tree, "dump", main.tree.dump)
        self.addCleanup(setattr, main.control, "accessibility_tree", main.control.accessibility_tree)
        main.control.resolve_target = lambda physical: None
        main.tree.dump = lambda: (_ for _ in ()).throw(RuntimeError("adb 树失败"))
        main.control.accessibility_tree = lambda: [{"text": "WLAN", "bounds": [0, 0, 10, 10]}]
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = main.command_tree(types.SimpleNamespace(physical=True))
        self.assertEqual(code, main.EXIT_OK)
        self.assertEqual(json.loads(stdout.getvalue())["source"], "accessibility")
        self.assertIn("adb 树失败", stderr.getvalue())

    def test_tree_virtual_source(self):
        import contextlib
        import io
        import types

        import main

        self.addCleanup(setattr, main.control, "resolve_target", main.control.resolve_target)
        self.addCleanup(setattr, main.tree, "dump_display", main.tree.dump_display)
        main.control.resolve_target = lambda physical: {"displayId": 4, "holder": "x", "workDir": "/tmp"}
        main.tree.dump_display = lambda display_id, work_dir: [{"text": "WLAN"}]
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            code = main.command_tree(types.SimpleNamespace(physical=False))
        self.assertEqual(code, main.EXIT_OK)
        self.assertEqual(json.loads(stdout.getvalue())["source"], "virtual")

class GeometryTest(unittest.TestCase):
    def test_ccl_splits_two_blocks(self):
        mask = np.zeros((20, 30), dtype=bool)
        mask[2:8, 2:10] = True
        mask[12:18, 18:28] = True
        boxes = ccl(mask)
        self.assertEqual(len(boxes), 2)
        self.assertEqual(sorted(boxes), [[2, 2, 10, 8], [18, 12, 28, 18]])

    def test_merge_boxes(self):
        merged = merge_boxes([[0, 0, 10, 10], [14, 0, 20, 10]], gap=10)
        self.assertEqual(merged, [[0, 0, 20, 10]])

    def test_iou(self):
        self.assertAlmostEqual(iou([0, 0, 10, 10], [0, 0, 10, 10]), 1.0)
        self.assertAlmostEqual(iou([0, 0, 10, 10], [5, 0, 15, 10]), 1 / 3)

    def test_row_group_reads_top_to_bottom(self):
        nodes = [
            {"box": [100, 50, 200, 80], "id": 2},
            {"box": [10, 50, 90, 80], "id": 1},
            {"box": [10, 200, 90, 230], "id": 3},
        ]
        ordered = row_groups(nodes)
        self.assertEqual([n["id"] for n in ordered], [1, 2, 3])


class IconsTest(unittest.TestCase):
    def test_detect_square(self):
        gray = np.full((200, 200), 255, dtype=np.uint8)
        gray[60:120, 60:120] = 40
        boxes = icons.detect(gray)
        self.assertEqual(len(boxes), 1)
        self.assertEqual(boxes[0], [60, 60, 120, 120])

    def test_drop_single_char_over_icon(self):
        texts = [
            {"text": "0", "box": [188, 358, 244, 413], "score": 0.89},
        ]
        boxes = [[194, 363, 239, 411]]
        kept = icons.drop_false_texts(texts, boxes)
        self.assertEqual(kept, [])

    def test_keep_high_score_char(self):
        texts = [{"text": "1", "box": [52, 87, 84, 131], "score": 1.0}]
        boxes = [[60, 94, 79, 125]]
        self.assertEqual(len(icons.drop_false_texts(texts, boxes)), 1)

    def test_keep_low_score_char_with_neighbor(self):
        texts = [
            {"text": "1", "box": [40, 70, 90, 120], "score": 0.84},
            {"text": "待办事项", "box": [100, 80, 260, 115], "score": 0.98},
        ]
        boxes = [[45, 72, 88, 118]]
        self.assertEqual(len(icons.drop_false_texts(texts, boxes)), 2)


if __name__ == "__main__":
    unittest.main()
