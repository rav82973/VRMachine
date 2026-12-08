{#- File Change reactor. Runs on the master when the event
      salt/beacon/<minion id>/file_change/<path of the changed file>
    arrives. The beacon watches the whole folder /etc/ssh; only a change
    to sshd_config itself is answered, by applying the state again on
    the minion that sent the event. That puts the known good text back.

    On the master this file is /srv/reactor/file_change.sls. Connect the
    event to it in /etc/salt/master.d/reactor.conf (step 5 of the State
    Builder does it for you):
      reactor:
        - 'salt/beacon/*/file_change/*':
          - /srv/reactor/file_change.sls

    If you change config_file in map.jinja, change the path here too. -#}
{% if data.get('path') == '/etc/ssh/sshd_config' %}
file_change_restore:
  local.state.apply:
    - tgt: {{ data['id'] }}
    - args:
      - mods: file_change
{% endif %}
