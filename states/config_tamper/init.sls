{#- Config Tamper: the baseline. The SSH service is stopped and stays off.

    READ THIS FIRST: applying this state switches SSH off on the minion.
    You can no longer log in to that machine over SSH, and neither can
    VRMachine (its terminal for that machine stops working). Salt itself
    keeps working, because the minion talks to the master on its own
    ports. Use it on a machine that is managed through Salt alone, and
    never on the Salt master.
    To undo it:  salt '<minion>' state.apply config_tamper.undo

    What it sets up on a minion:
      1. the SSH service stopped and not started at boot
      2. on Ubuntu, the socket that would start it on the first connection
         stopped as well
      3. the beacon that reports when the service starts (beacon.sls)

    When someone starts SSH again, the beacon sends the event
      salt/beacon/<minion id>/config_tamper/<service name>
    and the reactor file config_tamper.sls applies this state again.

    Apply it:  salt '<minion>' state.apply config_tamper -#}
{% from "config_tamper/map.jinja" import config_tamper with context %}

include:
  - config_tamper.beacon

{% if config_tamper.socket %}
# Ubuntu 22.10 and later start SSH from a socket on the first connection.
# Without this, the service would come back by itself.
config_tamper_socket_off:
  service.dead:
    - name: {{ config_tamper.socket }}
    - enable: False
    - onlyif: systemctl cat {{ config_tamper.socket }}
    - require_in:
      - service: config_tamper_service_off
{% endif %}

config_tamper_service_off:
  service.dead:
    - name: {{ config_tamper.service }}
    - enable: False

# One line in the log each time the baseline had to be put back.
config_tamper_record:
  cmd.script:
    - source: salt://config_tamper/files/scripts/record.sh
    - args: "'{{ config_tamper.service }}' '{{ config_tamper.log_file }}'"
    - onchanges:
      - service: config_tamper_service_off
