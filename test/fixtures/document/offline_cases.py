"""Real Python network guard and descendant checks; no inference or download."""
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[3]


class OfflineCases(unittest.TestCase):
    def guarded_env(self):
        # Test process copies its own environment. Runtime will use a host-built
        # allowlist instead; this is not a test of runtime credential isolation.
        env = os.environ.copy()
        env.update(MIRA_DOCUMENT_OFFLINE='1', HF_HUB_OFFLINE='1',
                   PYTHONPATH=str(ROOT / 'scripts/document/offline'))
        return env

    def test_network_attempts_denied_before_socket_io(self):
        program = """
import sys,socket,json
assert sys._mira_document_offline=='python-audit-v1'
out=[]
for event,attempt in [
 ('socket.getaddrinfo',lambda:socket.getaddrinfo('localhost',80)),
 ('socket.gethostbyname',lambda:socket.gethostbyname('localhost')),
 ('socket.gethostbyaddr',lambda:socket.gethostbyaddr('127.0.0.1'))]:
 try: attempt(); raise AssertionError('allowed '+event)
 except PermissionError as e: assert str(e)=='mira-document-offline: '+event;out.append(event)
for kind,event in [(socket.SOCK_STREAM,'socket.connect'),(socket.SOCK_STREAM,'socket.bind'),(socket.SOCK_DGRAM,'socket.sendto')]:
 with socket.socket(socket.AF_INET,kind) as s:
  try:
   if event.endswith('connect'):s.connect(('127.0.0.1',9))
   elif event.endswith('bind'):s.bind(('127.0.0.1',0))
   else:s.sendto(b'x',('127.0.0.1',9))
   raise AssertionError('allowed '+event)
  except PermissionError as e: assert str(e)=='mira-document-offline: '+event;out.append(event)
print(json.dumps(out))
"""
        value = subprocess.run([sys.executable, '-X', 'utf8', '-c', program],
                               env=self.guarded_env(), capture_output=True,
                               text=True, timeout=15, check=True)
        self.assertEqual(len(json.loads(value.stdout)), 6)

    def test_descendant_installs_same_hook(self):
        inner = "import sys,socket;assert sys._mira_document_offline=='python-audit-v1';socket.getaddrinfo('localhost',80)"
        program = ('import subprocess,sys; r=subprocess.run([sys.executable,"-c",'
                   + repr(inner) + '],capture_output=True,text=True,timeout=5);'
                   'assert r.returncode!=0 and "mira-document-offline: socket.getaddrinfo" in r.stderr;print("guarded")')
        value = subprocess.run([sys.executable, '-c', program], env=self.guarded_env(),
                               capture_output=True, text=True, timeout=15, check=True)
        self.assertEqual(value.stdout.strip(), 'guarded')



if __name__ == '__main__':
    unittest.main(verbosity=2)
