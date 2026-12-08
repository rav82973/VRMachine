{#- File Change: /etc/ssh/sshd_config is kept as a known good copy.

    What it sets up on a minion:
      1. sshd_config with the text of files/config/sshd_config.jinja.
         sshd checks the new file first; a file it rejects is not put
         in place. The file that was there is kept as a backup on the
         minion (/var/cache/salt/minion/file_backup).
      2. sshd reads the file again, when it is running
      3. the inotify beacon that watches the file (beacon.sls)

    When the file is changed, replaced or deleted, the beacon sends
      salt/beacon/<minion id>/file_change/<path of the file>
    and the reactor file file_change.sls applies this state again, which
    puts the known good text back.

    Before you apply it, read map.jinja: two of its values decide who
    can still log in over SSH.

    Apply it:  salt '<minion>' state.apply file_change -#}
{% from "file_change/map.jinja" import file_change with context %}

include:
  - file_change.beacon

# "sshd -t" needs this folder. It is missing until sshd has run once.
file_change_run_dir:
  file.directory:
    - name: /run/sshd
    - mode: '0755'

file_change_sshd_config:
  file.managed:
    - name: {{ file_change.config_file }}
    - source: salt://file_change/files/config/sshd_config.jinja
    - template: jinja
    - user: root
    - group: root
    - mode: '0600'
    - backup: minion
    - check_cmd: /usr/sbin/sshd -t -f
    - context:
        ssh: {{ file_change | json }}
    - require:
      - file: file_change_run_dir

# A running sshd reads its settings again. Open sessions stay open.
file_change_sshd_reload:
  cmd.run:
    - name: systemctl try-reload-or-restart {{ file_change.service }}
    - onlyif: systemctl is-active --quiet {{ file_change.service }}
    - onchanges:
      - file: file_change_sshd_config

# One line in the log each time the file had to be put back.
file_change_record:
  cmd.script:
    - source: salt://file_change/files/scripts/record.sh
    - args: "'{{ file_change.config_file }}' '{{ file_change.log_file }}'"
    - onchanges:
      - file: file_change_sshd_config
