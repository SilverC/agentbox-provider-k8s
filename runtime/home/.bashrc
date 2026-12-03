if [ -r /etc/profile.d/agentbox.sh ]; then
  . /etc/profile.d/agentbox.sh
fi
case $- in
  *i*) ;;
  *) return ;;
esac
export PS1='\u@\h:\w\$ '
