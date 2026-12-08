"""Host-selected Python network guard, not an OS or native-library sandbox.

This directory is only added to the admitted converter's explicit PYTHONPATH.
All Python descendants using that environment install the hook before imports.
"""
import os
import sys

if os.environ.get('MIRA_DOCUMENT_OFFLINE') == '1':
    try:
        # Socket construction itself is allowed: imports can inspect socket types.
        # Deny connection, resolution, listening and datagram transmission.
        forbidden = frozenset({
            'socket.connect', 'socket.bind', 'socket.getaddrinfo',
            'socket.gethostbyname', 'socket.gethostbyaddr', 'socket.sendto',
            'socket.sendmsg',
        })

        def guard(event, args):
            if event in forbidden:
                # No endpoint, source content or credentials enter this message.
                raise PermissionError('mira-document-offline: ' + event)

        sys.addaudithook(guard)
        sys._mira_document_offline = 'python-audit-v1'
    except BaseException:
        # Python normally continues after a sitecustomize exception. This route
        # must never launch unguarded after a failed guard installation.
        os._exit(74)
