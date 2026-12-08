{#- Config Tamper reactor. Runs on the master when the event
      salt/beacon/<minion id>/config_tamper/<service name>
    arrives. The event says whether the service is running now. When it
    is, the baseline state is applied again on the minion that sent it,
    which stops the service. A "stopped" event needs no answer.

    On the master this file is /srv/reactor/config_tamper.sls. Connect
    the event to it in /etc/salt/master.d/reactor.conf (step 5 of the
    State Builder does it for you):
      reactor:
        - 'salt/beacon/*/config_tamper/*':
          - /srv/reactor/config_tamper.sls -#}
{% set service = data.get('service_name', '') %}
{% if service and data.get(service, {}).get('running') %}
config_tamper_restore:
  local.state.apply:
    - tgt: {{ data['id'] }}
    - args:
      - mods: config_tamper
{% endif %}
