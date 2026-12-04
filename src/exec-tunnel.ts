import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Socket } from 'node:net';
import type { Writable } from 'node:stream';

const FRAME_LIMIT = 65536;
const READY = 0xffffffff;

// The exec stream carries length-prefixed bytes. A zero length is TCP FIN;
// actual stdin EOF is cancellation, including a dead worker/kubectl process.
// This keeps both TCP half-closes independent without orphaning the guest relay.
export const EXEC_TUNNEL_SCRIPT = String.raw`
import os, select, socket, struct, sys

LIMIT = 65536

def relay():
    guest = socket.create_connection(("127.0.0.1", int(sys.argv[1])), float(sys.argv[2]))
    try:
        guest.setblocking(False)
        os.set_blocking(0, False)
        os.set_blocking(1, False)
        incoming = bytearray()
        to_guest = bytearray()
        to_host = bytearray(struct.pack("!I", 0xffffffff))
        input_fin = guest_fin = write_closed = False
        poll = select.poll()
        poll.register(0, select.POLLIN)
        poll.register(1, select.POLLOUT)
        guest_fd = guest.fileno()
        guest_registered = False
        while True:
            while len(incoming) >= 4:
                size = struct.unpack("!I", incoming[:4])[0]
                if size > LIMIT or input_fin:
                    raise ValueError("Invalid tunnel frame")
                if len(incoming) < 4 + size or len(to_guest) + size > LIMIT:
                    break
                del incoming[:4]
                if size == 0:
                    input_fin = True
                else:
                    to_guest.extend(incoming[:size])
                    del incoming[:size]
            if input_fin and not to_guest and not write_closed:
                guest.shutdown(socket.SHUT_WR)
                write_closed = True
            if guest_fin and write_closed and not to_host:
                return
            # poll reports HUP even with no requested events: cancellation must
            # still close the guest socket while either direction is backpressured.
            poll.modify(0, select.POLLIN if len(incoming) < LIMIT + 4 and len(to_guest) < LIMIT else 0)
            poll.modify(1, select.POLLOUT if to_host else 0)
            room = LIMIT - len(to_host)
            events = (select.POLLIN if not guest_fin and room > 0 else 0) | (select.POLLOUT if to_guest else 0)
            if events:
                poll.register(guest_fd, events)
                guest_registered = True
            elif guest_registered:
                poll.unregister(guest_fd)
                guest_registered = False
            for fd, event in poll.poll():
                if fd in (0, 1) and event & (select.POLLHUP | select.POLLERR | select.POLLNVAL):
                    return
                if fd == 0 and event & select.POLLIN:
                    data = os.read(0, LIMIT + 4 - len(incoming))
                    if not data:
                        return
                    incoming.extend(data)
                elif fd == 1 and event & select.POLLOUT:
                    try:
                        count = os.write(1, to_host)
                        del to_host[:count]
                    except BlockingIOError:
                        pass
                elif fd == guest_fd:
                    if event & select.POLLERR:
                        raise OSError("Guest TCP connection failed")
                    if event & select.POLLOUT and to_guest:
                        try:
                            count = guest.send(to_guest)
                            del to_guest[:count]
                        except BlockingIOError:
                            pass
                    room = LIMIT - len(to_host)
                    if event & (select.POLLIN | select.POLLHUP) and not guest_fin and room > 0:
                        try:
                            data = guest.recv(room)
                        except BlockingIOError:
                            continue
                        to_host.extend(struct.pack("!I", len(data)))
                        to_host.extend(data)
                        if not data:
                            guest_fin = True
    finally:
        guest.close()

try:
    relay()
except (OSError, ValueError) as error:
    print("AgentBox exec tunnel: " + str(error), file=sys.stderr)
    sys.exit(1)
`;

function frame(data: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  return Buffer.concat([header, data]);
}

async function write(stream: Writable, data: Buffer, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    // A paused TCP reader cannot observe peer RST while the next hop is full.
    // Bound that stalled transfer without imposing an idle-connection timeout.
    const timer = setTimeout(
      () => reject(new Error('Exec tunnel made no write progress before its deadline.')),
      timeoutMs,
    );
    stream.write(data, (error) => {
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

/** The owning worker closes the socket/child on timeout, stop, or a failed identity check. */
export async function bridgeExecSocket(
  socket: Socket,
  child: ChildProcessWithoutNullStreams,
  onReady: () => Promise<void>,
  writeTimeoutMs = 30_000,
): Promise<void> {
  let ready = false;
  let remoteFin = false;
  let pending: Buffer = Buffer.alloc(0);
  let upload: Promise<void> | undefined;
  let uploadError: unknown;
  const send = async () => {
    // Node 22's default iterator destroys this duplex socket at readable EOF.
    // The response direction must remain open until the guest sends its FIN.
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      const bytes = chunk as Buffer;
      for (let start = 0; start < bytes.length; start += FRAME_LIMIT) {
        await write(child.stdin, frame(bytes.subarray(start, start + FRAME_LIMIT)), writeTimeoutMs);
      }
    }
    // Keep stdin open: closing it would cancel the still-readable TCP direction.
    await write(child.stdin, Buffer.alloc(4), writeTimeoutMs);
  };
  try {
    for await (const chunk of child.stdout) {
      pending = Buffer.concat([pending, chunk as Buffer]);
      while (pending.length >= 4) {
        const size = pending.readUInt32BE(0);
        if (size === READY) {
          if (ready) {
            throw new Error('Duplicate exec tunnel readiness frame.');
          }
          pending = pending.subarray(4);
          await onReady();
          ready = true;
          upload = send().catch((error: unknown) => {
            uploadError = error;
            child.stdout.destroy(
              error instanceof Error ? error : new Error('Tunnel upload failed.'),
            );
          });
          continue;
        }
        if (!ready || remoteFin || size > FRAME_LIMIT) {
          throw new Error('Invalid exec tunnel frame.');
        }
        if (pending.length < size + 4) {
          break;
        }
        const data = pending.subarray(4, size + 4);
        pending = pending.subarray(size + 4);
        if (size === 0) {
          remoteFin = true;
          socket.end();
        } else {
          await write(socket, data, writeTimeoutMs);
        }
      }
    }
    if (!ready || !remoteFin || pending.length) {
      throw new Error('Exec tunnel ended before completing its stream.');
    }
    await upload;
    if (uploadError) {
      throw uploadError;
    }
  } finally {
    socket.destroy();
    child.stdin.destroy();
    child.stdout.destroy();
    await upload;
  }
}
