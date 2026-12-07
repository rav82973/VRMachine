{#- Custom Event App reactor. Runs on the master when the event
      salt/beacon/<minion id>/custom_event_app/broken
    arrives, and runs fix.sh on the minion that sent it.

    The script comes from the state files of the master:
      /srv/salt/custom_event_app/files/scripts/fix.sh
    which a minion fetches as
      salt://custom_event_app/files/scripts/fix.sh

    Connect the event to this file in /etc/salt/master.d/reactor.conf
    (step 5 of the State Builder does it for you):
      reactor:
        - 'salt/beacon/*/custom_event_app/broken':
          - /srv/reactor/custom_event_app.sls -#}
custom_event_app_fix:
  local.cmd.script:
    - tgt: {{ data['id'] }}
    - args:
      - source: salt://custom_event_app/files/scripts/fix.sh
