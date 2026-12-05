# /srv/salt/top.sls - maps minions to the states they should get.
# With this in place, "sudo salt '*' state.apply" (no state name) applies labtest everywhere.

base:
  '*':
    - labtest
