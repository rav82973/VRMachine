# /srv/salt/webserver/init.sls - a second practice state: a small nginx web server.
#
# Apply it:  sudo salt 'salt-minion' state.apply webserver
# Check it:  sudo salt 'salt-minion' cmd.run 'curl -s http://localhost'
#
# It shows a package, a managed file and a service that restarts when the file changes.

webserver_package:
  pkg.installed:
    - name: nginx

webserver_index_page:
  file.managed:
    - name: /var/www/html/index.html
    - user: root
    - group: root
    - mode: '0644'
    - contents: |
        <!DOCTYPE html>
        <html lang="en">
        <head><meta charset="utf-8"><title>{{ grains['id'] }}</title></head>
        <body>
          <h1>Served by {{ grains['id'] }}</h1>
          <p>This page is managed by Salt.</p>
        </body>
        </html>
    - require:
      - pkg: webserver_package

webserver_service:
  service.running:
    - name: nginx
    - enable: True
    - watch:
      - file: webserver_index_page
