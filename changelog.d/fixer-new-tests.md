Changed: the fixer is told to put each new case in a test of its own. Before, a good fix was often refused because it added an assertion to an existing test.
The log event `fix.push` names the rules that refused a push.
