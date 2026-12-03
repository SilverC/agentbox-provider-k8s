# AgentBox Kubernetes workspace

The working directory is `/workspace`; the ordinary user is `vscode` and its
home is `/home/vscode`. Both directories use this box's persistent volume.
The host runs the AgentBox CLI and reaches this container through Kubernetes.

Native agents and their normal account sessions run inside this container.
Use the project's existing instructions and the user's chosen agent settings.
An ordinary terminal disconnect leaves running processes in this Pod alive.
Stopping the box or replacing its Pod ends those processes; persistent files
and login state remain. System packages installed into the container layer are
lost on replacement. Install reusable dependencies in the runtime image, or
keep user-level tools under the persistent home.

This runtime has no Docker daemon, desktop, VNC server, or browser. Local port
forwarding is available through the provider. A localhost preview URL works
on the computer running the AgentBox provider, not on an unrelated dashboard
server.
