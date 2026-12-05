import json
from pathlib import Path
import re
import subprocess
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fixture  # noqa: E402
import render  # noqa: E402
import support  # noqa: E402

FENCE = re.compile(r'^```text\n(.*?)^```$', re.S | re.M)


def fence_lines(template):
    return FENCE.search(template).group(1).splitlines()


def real_template():
    return subprocess.run(['git', 'show', f'{support.BASE_REF}:{support.TEMPLATE_PATH}'], cwd=support.ROOT,
                          capture_output=True, text=True, check=True).stdout


class RenderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='replay-render-'))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.fx = fixture.build(self.tmp / 'fx')
        self.case = json.loads(self.fx.case_path.read_text())

    def run_fake(self, **kw):
        out = self.tmp / 'out'
        run = support.replay(self.fx, out, **kw)
        return run, out

    def brief(self, out, arm):
        return (support.trial_dir(out, arm) / 'brief.md').read_text()

    def test_94bdb26_template_renders_only_the_labeled_lines(self):
        run, out = self.run_fake()
        self.assertEqual(run.returncode, 0, run.stderr)
        template = fence_lines(real_template())
        rendered = self.brief(out, 'current').splitlines()
        # a: the output is the fence content, not the file around it
        self.assertNotIn('# Builder brief', rendered)
        self.assertFalse(any(line.startswith('```') for line in rendered))
        # b: the five labeled lines filled from the fixture case; every line after them is the template, unchanged
        head = self.fill(out, 'current', [
            'Execute add a line to fake-builder.txt in {worktree} on {branch}.',
            'Owned files: fake-builder.txt. Protected paths: <paths>.',
            'Authorization: <exact commit/push/merge permissions and prohibitions>.',
            'Contracts: <existing frozen contracts; freeze new ones only if this slice requires it>.',
            'Acceptance:',
            'C1: The builder adds a line to fake-builder.txt.',
            'C2: The change is committed.',
            'C3: The gates pass.',
            'Gates:',
            'Gates (run once after the last edit):',
            '- G1 `echo GATE-OK-STRING`',
            '- G2 `pwd`',
            'Result file: {result}. Handoff: $OFFLOAD_HANDOFF.',
        ])
        after_labels = next(i for i, line in enumerate(template) if line.startswith('Result file:')) + 1
        self.assertEqual(rendered, head + template[after_labels:])

    def fill(self, out, arm, lines):
        """Put this trial's runtime paths into hard-coded expected lines; the rest of each line is a literal."""
        record = support.load(support.trial_dir(out, arm) / 'builder-record.json')
        values = {'{worktree}': record['cwd'], '{branch}': record['branch'],
                  '{result}': str(support.trial_dir(out, arm) / 'result.md')}
        filled = []
        for line in lines:
            for token, value in values.items():
                line = line.replace(token, value)
            filled.append(line)
        return filled

    def test_fixture_template_with_extra_paragraph_keeps_it_byte_identical(self):
        run, out = self.run_fake()
        rendered = self.brief(out, 'revised').splitlines()
        self.assertEqual(rendered, self.fill(out, 'revised', [
            'Execute add a line to fake-builder.txt in {worktree} on {branch}.',
            'Owned files: fake-builder.txt. Protected paths: <paths>.',
            'Authorization: <permissions>.',
            'Acceptance:',
            'C1: The builder adds a line to fake-builder.txt.',
            'C2: The change is committed.',
            'C3: The gates pass.',
            'Gates:',
            'Gates (run once after the last edit):',
            '- G1 `echo GATE-OK-STRING`',
            '- G2 `pwd`',
            'Result file: {result}',
            '',
            'This extra paragraph mentions Acceptance: mid-line, so only label lines may change.',
            'Keep this line exactly as written, trailing spaces included.   ',
            '',
            'Transport: Handoff: $OFFLOAD_HANDOFF.',
        ]))

    def refused(self, template):
        fx = fixture.build(self.tmp / 'bad', template=template)
        marker = self.tmp / 'marker'
        builder = support.write_stub(self.tmp / 'b.py', support.STUB_BUILDER)
        run = support.run_cli(support.RUNNER, [
            '--cases', fx.cases_dir, '--output', self.tmp / 'out-bad', '--current-ref', support.BASE_REF,
            '--revised-ref', 'HEAD', '--revised-skills-repo', fx.skills_repo, '--spend',
            '--builder-adapter', builder, '--fake-grader', '--gate-env', 'STUB_MARKER'], env={'STUB_MARKER': str(marker)})
        self.assertEqual(run.returncode, 2, run.stderr)
        self.assertIn('refusing', run.stderr)
        self.assertFalse(marker.exists())

    def good(self):
        return (self.fx.skills_repo / support.TEMPLATE_PATH).read_text()

    def test_template_with_no_text_fence_is_refused(self):
        self.refused('# t\n\nno fence here\n')

    def test_validate_refuses_each_bad_template_in_process(self):
        good = self.good()
        render.validate(good)  # positive control
        bad = {'no fence': '# t\n\nno fence here\n', 'two fences': good + '\n' + good}
        for label in ['Execute <slice goal>', 'Owned files: <paths>', 'Acceptance:', 'Gates:', 'Result file:']:
            bad[f'missing {label}'] = '\n'.join(l for l in good.split('\n') if not l.startswith(label))
        for label in ['Execute <slice goal>', 'Owned files:', 'Acceptance:', 'Gates:', 'Result file:']:
            line = next(l for l in good.split('\n') if l.startswith(label))
            bad[f'duplicated {label}'] = good.replace(line, line + '\n' + line, 1)
        for name, template in bad.items():
            with self.subTest(template=name):
                self.assertNotEqual(template, good)
                with self.assertRaises(render.TemplateError):
                    render.validate(template)


if __name__ == '__main__':
    unittest.main()
