{#- Switches the beacon "file_change" on. It is Salt's own "inotify"
    beacon under a name of its own (beacon_module).

    The inotify beacon needs the Python module pyinotify inside Salt's
    own Python. The first state installs it (from pypi.org, so the minion
    needs Internet access once). pyasyncore gives newer Pythons a module
    that pyinotify still imports.

    The beacon watches the folder, not the file: editors and "sed -i"
    replace a file with a new one, and a watch on the old file would
    miss that. The reactor then looks only at events for sshd_config.
    disable_during_state_run: Salt's own write of the file is not
    reported as a change.
    The minion sends events with the tag
      salt/beacon/<minion id>/file_change/<path of the changed file> -#}
{% from "file_change/map.jinja" import file_change with context %}

file_change_pyinotify:
  pip.installed:
    - pkgs:
      - pyinotify
      - pyasyncore
    - reload_modules: True

# The minion looks for beacons again, now that pyinotify is there.
file_change_beacons_refresh:
  module.run:
    - saltutil.refresh_beacons: []
    - onchanges:
      - pip: file_change_pyinotify

beacon_file_change:
  beacon.present:
    - name: file_change
    - save: True
    - beacon_module: inotify
    - files:
        {{ file_change.watch_dir }}:
          mask:
            - close_write
            - moved_to
            - create
            - delete
            - attrib
    - disable_during_state_run: True
    - require:
      - pip: file_change_pyinotify
      - module: file_change_beacons_refresh
