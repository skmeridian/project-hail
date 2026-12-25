Fixed: the merge step of `hail worker` reads the operator's stop (`hail kill-switch`). Before, it refused every merge because it "could not read the global stop setting".
