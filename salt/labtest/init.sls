# /srv/salt/labtest/init.sls - a small state to practise with.
#
# Apply it:      sudo salt '*' state.apply labtest
# Dry run first: sudo salt '*' state.apply labtest test=True
#
# It uses the three building blocks you will meet most often:
# pkg.installed, file.directory and file.managed (with Jinja and a requisite).

labtest_packages:
  pkg.installed:
    - pkgs:
      - tree
      - jq

labtest_directory:
  file.directory:
    - name: /opt/saltlab
    - user: root
    - group: root
    - mode: '0755'

labtest_marker_file:
  file.managed:
    - name: /opt/saltlab/managed-by-salt.txt
    - user: root
    - group: root
    - mode: '0644'
    - contents: |
        This file is managed by Salt. Manual edits are overwritten on the next state run.
        Minion: {{ grains['id'] }}
        OS: {{ grains['os'] }} {{ grains['osrelease'] }}
    - require:
      - file: labtest_directory
