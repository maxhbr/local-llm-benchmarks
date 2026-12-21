"""Tests for run_benchmarks.py's service bring-up feature (start_command).

Covers config parsing (ServiceSpec), the /v1/models readiness logic and
the per-model lifecycle (bring-up once, teardown after the model's last
job) without touching real services: probe_models is monkeypatched.
"""

import importlib.util
import json
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "run_benchmarks.py"

CONFIG = """
[[endpoints]]
name = "t"
url = "http://localhost:22545/v1"

  [[endpoints.models]]
  name = "Muse"
  alias = "muse"
  start_command = "vllm-dockerized-Muse"
  startup_timeout = 120
  [endpoints.models.env]
  KV_CACHE_DTYPE = "nvfp4_swa_fp8"
  [endpoints.models.metadata]
  backend = "vllm"
"""


def load_module():
    spec = importlib.util.spec_from_file_location("run_benchmarks", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


rb = load_module()


class ServiceSpecParsingTests(unittest.TestCase):
    def build(self, model_extra: str) -> rb.Job:
        cfg = tomllib.loads(CONFIG.replace("  backend = \"vllm\"", model_extra))
        plan = rb.build_plan(cfg, None, None, None)
        jobs = [j for j in plan.jobs if j.bench != "smoke"] or plan.jobs
        return plan.jobs[0]

    def test_spec_derives_port_from_url(self):
        job = self.build("  backend = \"vllm\"")
        assert job.service is not None
        self.assertEqual(job.service.port, 22545)
        self.assertEqual(job.service.start_command, "vllm-dockerized-Muse")
        self.assertEqual(job.service.startup_timeout, 120.0)
        self.assertEqual(job.service.stop_after, "auto")
        self.assertEqual(job.service.env, {"KV_CACHE_DTYPE": "nvfp4_swa_fp8"})
        self.assertEqual(job.service.metadata, {"backend": "vllm"})

    def test_no_start_command_means_no_spec(self):
        cfg = tomllib.loads(CONFIG.replace("start_command = \"vllm-dockerized-Muse\"", ""))
        plan = rb.build_plan(cfg, None, None, None)
        self.assertTrue(all(j.service is None for j in plan.jobs))

    def test_port_required_when_url_has_none(self):
        cfg = tomllib.loads(CONFIG.replace("localhost:22545", "localhost"))
        with self.assertRaises(SystemExit):
            rb.build_plan(cfg, None, None, None)

    def test_explicit_port_and_ready_ids(self):
        cfg = tomllib.loads(
            CONFIG.replace(
                "startup_timeout = 120",
                "port = 1\nstartup_timeout = 120\nready_ids = [\"localhost:22545\"]",
            )
        )
        plan = rb.build_plan(cfg, None, None, None)
        job = plan.jobs[0]
        assert job.service is not None
        self.assertEqual(job.service.port, 1)
        self.assertEqual(job.service.ready_ids, ["localhost:22545"])

    def test_list_form_start_command_accepted(self):
        cfg = tomllib.loads(CONFIG.replace(
            "start_command = \"vllm-dockerized-Muse\"",
            "start_command = [\"podman\", \"run\", \"vllm\"]",
        ))
        plan = rb.build_plan(cfg, None, None, None)
        job = plan.jobs[0]
        assert job.service is not None
        self.assertEqual(job.service.start_command, ["podman", "run", "vllm"])

    def test_empty_start_command_rejected(self):
        cfg = tomllib.loads(CONFIG.replace(
            "start_command = \"vllm-dockerized-Muse\"", "start_command = \"\"",
        ))
        with self.assertRaises(SystemExit):
            rb.build_plan(cfg, None, None, None)

    def test_bad_stop_after_rejected(self):
        cfg = tomllib.loads(CONFIG.replace(
            "startup_timeout = 120", "startup_timeout = 120\nstop_after = \"sometimes\"",
        ))
        with self.assertRaises(SystemExit):
            rb.build_plan(cfg, None, None, None)


class ServiceReadyTests(unittest.TestCase):
    def spec(self, ready_ids=None):
        return rb.ServiceSpec(start_command="x", port=22545, ready_ids=ready_ids)

    def test_none_means_down(self):
        self.assertFalse(rb.service_ready(None, "Muse", self.spec()))

    def test_membership_without_ready_ids(self):
        spec = self.spec()
        self.assertTrue(rb.service_ready(["Muse", "localhost:22545"], "Muse", spec))
        self.assertFalse(rb.service_ready(["Other"], "Muse", spec))

    def test_ready_ids_must_match_exactly(self):
        spec = self.spec(ready_ids=["localhost:22545"])
        self.assertTrue(rb.service_ready(["localhost:22545"], "Muse", spec))
        # A different launcher on the same port serving a superset is not
        # the requested service.
        self.assertFalse(rb.service_ready(["localhost:22545", "Muse"], "Muse", spec))
        self.assertFalse(rb.service_ready(["Muse"], "Muse", spec))


class LifecycleTests(unittest.TestCase):
    """ensure_service_up: bring up once per model, tear down after last job."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.out = Path(self.tmp.name)

    def plan_with_two_benches(self) -> rb.Plan:
        cfg = tomllib.loads(CONFIG.replace(
            "name = \"t\"", "name = \"t\"\nbenchmarks = [\"llama-benchy\"]",
        ))
        return rb.build_plan(cfg, None, None, None)

    def test_bring_up_once_teardown_after_last(self):
        plan = self.plan_with_two_benches()
        # jobs: [smoke, llama-benchy] for the one model
        self.assertEqual(len(plan.jobs), 2)
        states: dict = {}
        calls = {"up": 0, "down": 0}

        def fake_up(job, output_dir):
            calls["up"] += 1
            return True, True

        with mock.patch.object(rb, "bring_up_service", side_effect=fake_up), \
             mock.patch.object(rb, "stop_service", side_effect=lambda *a: calls.__setitem__("down", calls["down"] + 1)):
            # first job (smoke) brings the service up, no teardown yet
            self.assertTrue(rb.ensure_service_up(plan.jobs[0], plan, states))
            self.assertEqual(calls, {"up": 1, "down": 0})
            # last job: no second bring-up, teardown runs once
            self.assertTrue(rb.ensure_service_up(plan.jobs[1], plan, states))
            self.assertEqual(calls, {"up": 1, "down": 1})
            # any further call (e.g. re-run loop) does not tear down twice
            self.assertTrue(rb.ensure_service_up(plan.jobs[1], plan, states))
            self.assertEqual(calls, {"up": 1, "down": 1})

    def test_reused_service_not_stopped_by_auto(self):
        plan = self.plan_with_two_benches()
        states: dict = {}
        with mock.patch.object(rb, "bring_up_service", return_value=(True, False)), \
             mock.patch.object(rb, "stop_service") as stop:
            rb.ensure_service_up(plan.jobs[0], plan, states)
            rb.ensure_service_up(plan.jobs[1], plan, states)
            stop.assert_not_called()  # stop_after="auto" keeps foreign containers

    def test_stop_after_true_stops_even_when_reused(self):
        cfg = tomllib.loads(CONFIG.replace(
            "name = \"t\"", "name = \"t\"\nbenchmarks = [\"llama-benchy\"]",
        ).replace(
            "startup_timeout = 120", "startup_timeout = 120\nstop_after = true",
        ))
        plan = rb.build_plan(cfg, None, None, None)
        states: dict = {}
        with mock.patch.object(rb, "bring_up_service", return_value=(True, False)), \
             mock.patch.object(rb, "stop_service") as stop:
            rb.ensure_service_up(plan.jobs[0], plan, states)
            rb.ensure_service_up(plan.jobs[1], plan, states)
            stop.assert_called_once()

    def test_failed_bringup_gates_model(self):
        plan = self.plan_with_two_benches()
        states: dict = {}
        with mock.patch.object(rb, "bring_up_service", return_value=(False, False)), \
             mock.patch.object(rb, "stop_service") as stop:
            self.assertFalse(rb.ensure_service_up(plan.jobs[0], plan, states))
            self.assertFalse(rb.ensure_service_up(plan.jobs[1], plan, states))
            stop.assert_not_called()


class BringUpServiceTests(unittest.TestCase):
    """The bring-up state machine against a fake endpoint."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.out = Path(self.tmp.name)

    def job(self, **spec_overrides) -> rb.Job:
        cfg = tomllib.loads(CONFIG.replace(
            "startup_timeout = 120",
            "startup_timeout = 5\npoll_interval = 0.01\n" + spec_overrides.pop("toml_extra", ""),
        ))
        plan = rb.build_plan(cfg, None, None, None)
        self.job_model_dir = self.out / rb.slugify_model(plan.jobs[0].display_name)
        return plan.jobs[0]

    def test_reuses_running_service_without_starting(self):
        job = self.job()
        with mock.patch.object(rb, "probe_models", return_value=["Muse", "localhost:22545"]), \
             mock.patch.object(rb, "subprocess") as sub:
            ok, started = rb.bring_up_service(job, self.out)
        self.assertTrue(ok)
        self.assertFalse(started)
        sub.Popen.assert_not_called()
        info = json.loads((self.job_model_dir / "service.json").read_text())
        self.assertEqual(info["outcome"], "reused")
        self.assertEqual(info["port"], 22545)
        self.assertEqual(info["metadata:backend"], "vllm")

    def test_starts_service_and_waits_for_model(self):
        job = self.job()
        # port busy with the wrong service first, then the right one
        probes = iter([["Other"], None, ["Muse"]])
        proc = mock.Mock()
        proc.poll.return_value = None
        proc.pid = 4242
        with mock.patch.object(rb, "probe_models", side_effect=lambda *a: next(probes, ["Muse"])), \
             mock.patch.object(rb, "stop_port_publishers", return_value="podman rm -f abc") as rm, \
             mock.patch.object(rb, "subprocess") as sub:
            sub.Popen.return_value = proc
            ok, started = rb.bring_up_service(job, self.out)
        self.assertTrue(ok)
        self.assertTrue(started)
        rm.assert_called_once_with(22545)  # wrong-service container removed
        sub.Popen.assert_called_once()
        info = json.loads((self.job_model_dir / "service.json").read_text())
        self.assertEqual(info["outcome"], "started")
        self.assertEqual(info["served_ids"], ["Muse"])

    def test_ready_ids_goes_through_wrong_launcher(self):
        # ninfer-style: the generic id answers, but ready_ids wants the
        # launcher's own single id.
        job = self.job(toml_extra="ready_ids = [\"inkling2-mini\"]\n")
        job.model = "localhost:22545"
        probes = iter([["localhost:22545"], None, ["inkling2-mini"]])
        proc = mock.Mock()
        proc.poll.return_value = None
        proc.pid = 4242
        with mock.patch.object(rb, "probe_models", side_effect=lambda *a: next(probes, ["inkling2-mini"])), \
             mock.patch.object(rb, "stop_port_publishers", return_value=None), \
             mock.patch.object(rb, "subprocess") as sub:
            sub.Popen.return_value = proc
            ok, started = rb.bring_up_service(job, self.out)
        self.assertTrue(ok)
        self.assertTrue(started)

    def test_start_command_exit_fails_bringup(self):
        job = self.job()
        proc = mock.Mock()
        proc.pid = 4242
        proc.poll.return_value = 7
        with mock.patch.object(rb, "probe_models", return_value=None), \
             mock.patch.object(rb, "stop_port_publishers", return_value=None), \
             mock.patch.object(rb, "subprocess") as sub:
            sub.Popen.return_value = proc
            ok, started = rb.bring_up_service(job, self.out)
        self.assertFalse(ok)
        self.assertFalse(started)
        info = json.loads((self.job_model_dir / "service.json").read_text())
        self.assertEqual(info["outcome"], "failed")
        self.assertIn("rc=7", info["error"])

    def test_timeout_writes_failure(self):
        job = self.job()
        job.service.startup_timeout = 0.05
        proc = mock.Mock()
        proc.poll.return_value = None
        proc.pid = 4242
        with mock.patch.object(rb, "probe_models", return_value=None), \
             mock.patch.object(rb, "stop_port_publishers", return_value=None), \
             mock.patch.object(rb, "subprocess") as sub:
            sub.Popen.return_value = proc
            ok, started = rb.bring_up_service(job, self.out)
        self.assertFalse(ok)
        info = json.loads((self.job_model_dir / "service.json").read_text())
        self.assertEqual(info["outcome"], "failed")
        self.assertIn("timeout", info["error"])

    def test_missing_launcher_fails_cleanly(self):
        job = self.job()
        with mock.patch.object(rb, "probe_models", return_value=None), \
             mock.patch.object(rb, "stop_port_publishers", return_value=None), \
             mock.patch.object(rb, "subprocess") as sub:
            sub.Popen.side_effect = FileNotFoundError("vllm-dockerized-X: not found")
            ok, started = rb.bring_up_service(job, self.out)
        self.assertFalse(ok)
        info = json.loads((self.job_model_dir / "service.json").read_text())
        self.assertEqual(info["outcome"], "failed")
        self.assertIn("not found", info["error"])

    def test_service_log_written(self):
        job = self.job()
        probes = iter([None, ["Muse"]])
        proc = mock.Mock()
        proc.poll.return_value = None
        proc.pid = 4242
        with mock.patch.object(rb, "probe_models", side_effect=lambda *a: next(probes, ["Muse"])), \
             mock.patch.object(rb, "stop_port_publishers", return_value=None), \
             mock.patch.object(rb, "subprocess") as sub:
            sub.Popen.return_value = proc
            rb.bring_up_service(job, self.out)
        # Popen was handed an open log file for the model dir
        log_arg = sub.Popen.call_args.kwargs.get("stdout")
        self.assertEqual(getattr(log_arg, "name", None), str(self.job_model_dir / "service.log"))


if __name__ == "__main__":
    unittest.main()
