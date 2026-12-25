Fixed: `hail gc --host-gone` measures how long a host was silent on the database's clock. A wrong clock on the host that runs the command could give up a host that was alive.
