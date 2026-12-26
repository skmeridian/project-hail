Fixed: a worker whose output can no longer be written (its reader is gone, or the disk is full) stops in order with exit code 1. It ends its agents and gives its jobs back. Before, it crashed and left its agents running.

Fixed: an agent that was interrupted because its worker stops no longer counts as one that gave no usable answer.
