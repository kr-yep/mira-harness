"""Actual supervisor pipes/Job, deliberately invalid synthetic source: no Docling."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[3]
SUPERVISOR=ROOT/'scripts/document/document_supervisor.py'
sys.path.insert(0,str(ROOT/'scripts/document'))
import document_supervisor as supervisor


class SupervisorCases(unittest.TestCase):
    def run_case(self,control=None,close_owner=False):
        with tempfile.TemporaryDirectory(prefix='mira-supervisor-') as name:
            root=Path(name).resolve();hub=root/'hub';hub.mkdir()
            (root/'source.pdf').write_bytes(b'%PDF-1.7 invalid bounded source')
            request={'schema':'mira-document-pipeline-v1','operation':'document-'+'a'*64,'nonce':'test-nonce',
                'root':str(root),'source':{'path':str(root/'source.pdf'),'sha256':'0'*64,
                'bytes':(root/'source.pdf').stat().st_size,'originalName':'合成否定案例.pdf'},'pages':[1],
                'profile':{'maxSourceBytes':1024,'maxTotalPages':10,'maxSelectedPages':2,'maxOutputBytes':1024,
                    'maxOutputFiles':8,'maxImagePixels':100,
                    'threads':1,'wallSeconds':30,'maxProcesses':4,'maxMemoryBytes':256*1024**2,'maxWorkspaceBytes':1024*1024},
                'tool':{'python':sys.executable,'wrapper':str(root/'never-called-convert_pdf.py'),'doclingVersion':'2.133.0'},
                'cache':{'hub':str(hub),'formula':False}}
            payload=(json.dumps(request,ensure_ascii=False)+'\n').encode('utf8')
            request_path=root/'request.json';request_path.write_bytes(payload)
            environment={'SystemRoot':os.environ['SystemRoot'],'WINDIR':os.environ['SystemRoot'],
                         'PYTHONUTF8':'1','PYTHONDONTWRITEBYTECODE':'1','PYTHONNOUSERSITE':'1'}
            with (root/'stdout.log').open('wb') as stdout,(root/'stderr.log').open('wb') as stderr:
                process=subprocess.Popen([sys.executable,'-B','-X','utf8',str(SUPERVISOR),str(request_path)],stdin=subprocess.PIPE,stdout=stdout,stderr=stderr,
                    env=environment,creationflags=subprocess.CREATE_NO_WINDOW)
                try:
                    if control is not None:
                        process.stdin.write((json.dumps(control)+'\n').encode());process.stdin.flush()
                    if close_owner:process.stdin.close()
                    status=process.wait(timeout=10)
                finally:
                    if process.poll() is None:process.kill();process.wait(timeout=5)
                    if not process.stdin.closed:process.stdin.close()
            errors=(root/'stderr.log').read_text(encoding='utf8')
            self.assertNotIn('Fatal Python error',errors)
            self.assertEqual(status,2,errors)
            receipt=json.loads((root/'supervisor-result.json').read_text(encoding='utf8'))
            self.assertEqual(receipt['treeStatus'],'confirmed')
            self.assertTrue(receipt['snapshot']['roots_signaled'])
            self.assertEqual(receipt['snapshot']['active_processes'],0)
            self.assertFalse(receipt['pipelineComplete'])
            self.assertFalse((root/'bundle').exists(),'negative fixtures must not invoke converter')
            self.assertEqual((root/'source.pdf').read_bytes(),b'%PDF-1.7 invalid bounded source')
            # No links created; only this resolved TemporaryDirectory is cleaned.
            self.assertEqual(root,Path(name).resolve())
            return receipt

    def test_open_owner_pipe_does_not_abort_interpreter_shutdown(self):
        receipt=self.run_case()
        self.assertEqual(receipt['rootExit'],1)
        self.assertIsNone(receipt['stopReason'])
        self.assertGreaterEqual(receipt['snapshot']['total_processes'],1)

    def test_owner_eof_cancels_without_a_false_completion(self):
        receipt=self.run_case(close_owner=True)
        self.assertEqual(receipt['stopReason'],'owner-pipe-closed')

    def test_exact_owner_cancel(self):
        receipt=self.run_case({'action':'cancel','operation':'document-'+'a'*64,'nonce':'test-nonce'})
        self.assertEqual(receipt['stopReason'],'owner-cancel')

    def test_wrong_nonce_fails_closed(self):
        receipt=self.run_case({'action':'cancel','operation':'document-'+'a'*64,'nonce':'wrong'})
        self.assertIn('invalid control owner',receipt['error'])

    def test_monitor_counts_output_separately_from_owned_input_and_temp(self):
        with tempfile.TemporaryDirectory(prefix='mira-monitor-') as name:
            root=Path(name).resolve();(root/'bundle').mkdir();(root/'temp').mkdir()
            (root/'source.pdf').write_bytes(b'12345');(root/'temp/alias.pdf').write_bytes(b'12345')
            (root/'bundle/page.png').write_bytes(b'123');(root/'bundle/note.md').write_bytes(b'1')
            self.assertEqual(supervisor.workspace_usage(root,4),{'workspaceBytes':14,'outputBytes':4,'outputFiles':2})

    def test_expected_temp_disappearance_does_not_mask_missing_root(self):
        with tempfile.TemporaryDirectory(prefix='mira-monitor-race-') as name:
            root=Path(name).resolve();temporary=root/'temporary';temporary.mkdir();(root/'source.pdf').write_bytes(b'x')
            original=os.scandir
            def observed(directory):
                if Path(directory)==temporary:
                    temporary.rmdir()  # Actual deletion at the traversal barrier.
                return original(directory)
            with patch.object(supervisor.os,'scandir',observed):
                self.assertEqual(supervisor.workspace_usage(root,4),{'workspaceBytes':1,'outputBytes':0,'outputFiles':0})
            with self.assertRaises(FileNotFoundError):supervisor.workspace_usage(root/'missing',4)

    def test_reparse_rejection_records_relative_entry_without_exposing_target(self):
        with tempfile.TemporaryDirectory(prefix='mira-monitor-link-') as name:
            root=Path(name).resolve();(root/'temp').mkdir();entry=root/'temp/alias.pdf';entry.write_bytes(b'x')
            outside=root.parent/'private-outside-target';original=Path.resolve
            def resolve(path,*args,**kwargs):
                return outside if path==entry else original(path,*args,**kwargs)
            with patch.object(Path,'resolve',resolve):
                with self.assertRaisesRegex(ValueError,r'workspace link/reparse rejected.*temp/alias.pdf') as failure:
                    supervisor.workspace_usage(root,4)
            self.assertNotIn(str(root),str(failure.exception))
            self.assertNotIn('private-outside-target',str(failure.exception))
            self.assertEqual(entry.read_bytes(),b'x')


if __name__=='__main__':unittest.main(verbosity=2)
