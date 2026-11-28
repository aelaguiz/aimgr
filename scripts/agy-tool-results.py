#!/usr/bin/env python3
"""Read displayable tool results from one verified local Antigravity conversation."""
import json
import os
import re
import stat
import sys

LIMIT = 64 * 1024 * 1024
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
TIMES = re.compile(r'^(?:(?:Created|Completed) At: \d{4}-\d\d-\d\dT[0-9:.+-]+Z?\n)+')
# Only the displayed result of a matching model tool call can enter the handoff.
RESULTS = {'GENERIC', 'VIEW_FILE', 'RUN_COMMAND', 'COMMAND_STATUS', 'CODE_ACTION',
           'LIST_DIRECTORY', 'FIND', 'GREP_SEARCH', 'SEARCH_WEB', 'READ_URL_CONTENT'}


def safe(fd, directory):
    info = os.fstat(fd)
    valid = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= LIMIT
    if not valid or info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise ValueError('unsafe transcript')


def read(home, conversation):
    if not re.fullmatch('[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', conversation):
        raise ValueError('invalid conversation')
    fd = os.open(home, DIRECTORY)
    try:
        for component in ('.gemini', 'antigravity-cli', 'brain', conversation, '.system_generated', 'logs'):
            safe(fd, True)
            child = os.open(component, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        safe(fd, True)
        file_fd = os.open('transcript_full.jsonl', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    finally:
        os.close(fd)
    with os.fdopen(file_fd, 'rb') as file:
        safe(file.fileno(), False)
        pending = []
        output = []
        calls = []
        size = 0
        for raw in file:
            size += len(raw)
            if size > LIMIT:
                raise ValueError('transcript too large')
            if not raw.strip():
                continue
            row = json.loads(raw)
            if row.get('source') != 'MODEL':
                continue
            if row.get('type') == 'PLANNER_RESPONSE':
                if pending:
                    # The next model turn closes the preceding batch. Missing
                    # or unfamiliar results cannot be associated by position.
                    raise ValueError('incomplete tool results')
                for tool in row.get('tool_calls', []):
                    record = {'name': tool['name']}
                    calls.append(record)
                    pending.append(record)
            elif pending:
                if row.get('type') not in RESULTS or not isinstance(row.get('content'), str):
                    raise ValueError('unrecognized tool result')
                output.append(TIMES.sub('', row['content']))
                if len(output) == len(pending):
                    if len(pending) == 1:
                        pending[0]['text'] = output[0]
                    else:
                        # Native parallel results have no per-call identifier.
                        # Carry the batch together in its native display order.
                        pending[-1]['batch'] = list(output)
                    pending.clear()
                    output.clear()
        if pending:
            raise ValueError('unfinished tool call')
        return calls


if __name__ == '__main__':
    try:
        json.dump(read(sys.argv[1], sys.argv[2]), sys.stdout)
    except (OSError, ValueError, KeyError, TypeError):
        sys.exit(1)
